package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/miwi/streamerchat/internal/applog"
	"github.com/miwi/streamerchat/internal/chat"
	"github.com/miwi/streamerchat/internal/eventsub"
	"github.com/miwi/streamerchat/internal/fsutil"
	"github.com/miwi/streamerchat/internal/platform"
	"github.com/miwi/streamerchat/internal/selfupdate"
	"github.com/miwi/streamerchat/internal/sevenTV"
	"github.com/miwi/streamerchat/internal/twitch"
	"github.com/miwi/streamerchat/internal/version"
	"github.com/miwi/streamerchat/internal/youtube"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

// Twitch Client ID for the device-code OAuth flow. Client IDs in
// public OAuth apps are not secrets — only client_secret is, and we
// never use one (device-code flow doesn't need it). Baked in so
// fresh installs without a config can log in out of the box.
// Can still be overridden at build time via -ldflags "-X main.defaultClientID=...".
var defaultClientID = "opez5azi81po1xb4hb581ikw3xo04y"

type HubConfig struct {
	Channels     []string `json:"channels"`
	Highlights   []string `json:"highlights"`
	Theme        string   `json:"theme"`
	OnlyShowLive bool     `json:"only_show_live"`
	// MuteLiveNotifications turns off the "channel went live" notice.
	// Stored inverted so the zero value keeps notifications ON.
	MuteLiveNotifications bool   `json:"mute_live_notifications"`
	Locale                string `json:"locale"`
	NotifSound            string `json:"notif_sound"`
	// HideTimestamps stores the inverse so that the zero value (false)
	// keeps the historic default of "timestamps visible". A simple
	// ShowTimestamps would silently invert for users who upgrade.
	HideTimestamps bool `json:"hide_timestamps"`

	// UpdateChannel selects which GitHub release stream the self-updater
	// follows. Empty / "stable" → /releases/latest (skips prereleases).
	// "beta" → newest release that isn't tagged -alpha. "alpha" → newest
	// release at all (including -alpha prereleases).
	UpdateChannel string `json:"update_channel"`

	// FontSize is the user-chosen chat font size in pixels (10–22).
	// Zero / unset = 14 (the historic default). Applied as a CSS var
	// on :root so all chat messages scale together.
	FontSize int `json:"font_size"`

	// Split view: two chats side by side. SplitLeft / SplitRight are
	// channel keys as in Channels; both empty = no split. SplitRatio is
	// the width share of the left chat (see clampSplitRatio).
	SplitLeft  string  `json:"split_left,omitempty"`
	SplitRight string  `json:"split_right,omitempty"`
	SplitRatio float64 `json:"split_ratio,omitempty"`

	// Own channels (see own_channel.go). OwnChannelMode is one of the
	// ownMode* values, "" = tab. OwnChannelAlways also shows them while
	// the stream is offline. OwnYouTube is the user's YouTube handle; the
	// own Twitch channel is the login.
	OwnChannelMode   string `json:"own_channel_mode,omitempty"`
	OwnChannelAlways bool   `json:"own_channel_always,omitempty"`
	OwnYouTube       string `json:"own_youtube,omitempty"`

	// TimeoutPresets are the timeout buttons in the user card, in
	// seconds. nil/empty = config.DefaultTimeoutPresets.
	TimeoutPresets []int `json:"timeout_presets,omitempty"`

	// Optional extras of the own channel, both off by default: the
	// activity feed (follows, subs, raids, ...) and the chat stats.
	ActivityFeed bool `json:"activity_feed,omitempty"`
	ChatStats    bool `json:"chat_stats,omitempty"`
	// UserList shows the list of users in the chat next to every chat,
	// not only the own one. Off by default.
	UserList bool `json:"user_list,omitempty"`
	// StatsIgnoredUsers are left out of the chat stats (bots). nil/empty
	// = config.DefaultStatsIgnoredUsers. Lowercase logins.
	StatsIgnoredUsers []string `json:"stats_ignored_users,omitempty"`

	// Optional Twitch auth for sending messages
	ClientID string `json:"client_id"`
	Username string `json:"username"`
	UserID   string `json:"user_id"`

	// AccessToken / RefreshToken live in the OS keyring (see
	// twitch_creds.go) and are only held in memory. `json:"-"` is
	// load-bearing: before v0.5.2 they were tagged and every Save() wrote
	// them back to config.json in plain text, undoing the keyring move.
	AccessToken  string `json:"-"`
	RefreshToken string `json:"-"`

	// LegacyAccessToken / LegacyRefreshToken map the old plaintext JSON
	// keys. They are read once for migration into the keyring and are
	// otherwise empty (omitempty drops them from the file). The only time
	// they are written is the explicit fallback in saveTwitchTokens when
	// the OS keyring is unavailable — better than forcing a re-login on
	// every start.
	LegacyAccessToken  string `json:"access_token,omitempty"`
	LegacyRefreshToken string `json:"refresh_token,omitempty"`

	// LoadWarning is shown once to the user when the config could not be
	// read and defaults were used. Never persisted.
	LoadWarning string `json:"-"`
}

// helixHTTPClient bounds chathub's direct Helix calls (live status,
// chatters, channel-id resolution, user card). http.DefaultClient has no
// timeout; resolveChannelID runs inside the frontend's badge lookup, so a
// stalled request could freeze a channel's chat rendering.
var helixHTTPClient = &http.Client{Timeout: 15 * time.Second}

// hubSaveMu serializes HubConfig.Save calls (token refresh goroutine,
// UI-bound setters, login goroutine all save). It does not protect
// concurrent field mutation — that still needs App.mu.
var hubSaveMu sync.Mutex

func loadHubConfig() *HubConfig {
	cfg := &HubConfig{Channels: []string{}, Theme: "dark"}
	path := hubConfigPath()
	log.Printf("[CONFIG] Loading from: %s", path)
	data, err := os.ReadFile(path)
	if err != nil {
		if !os.IsNotExist(err) {
			log.Printf("[CONFIG] Read failed, using defaults: %v", err)
			cfg.LoadWarning = fmt.Sprintf("Could not read config (%v) — running with default settings.", err)
		} else {
			log.Printf("[CONFIG] Not found (will create on save)")
		}
		return cfg
	}
	if err := json.Unmarshal(data, cfg); err != nil {
		// A corrupt file must not be silently replaced by defaults on the
		// next Save — that used to wipe every channel and highlight.
		// Keep a copy next to it and tell the user.
		log.Printf("[CONFIG] Parse error: %v", err)
		fresh := &HubConfig{Channels: []string{}, Theme: "dark"}
		if backup, bErr := fsutil.BackupCorrupt(path, data); bErr == nil {
			fresh.LoadWarning = fmt.Sprintf("Config file was corrupt and has been reset. Your old file was saved as %s", backup)
		} else {
			log.Printf("[CONFIG] %v", bErr)
			fresh.LoadWarning = "Config file was corrupt and has been reset (backup failed, see log)."
		}
		return fresh
	}
	log.Printf("[CONFIG] Loaded %d channels, %d highlights", len(cfg.Channels), len(cfg.Highlights))
	return cfg
}

// Save writes the config atomically (temp file + rename) with 0600
// permissions: a crash mid-write must never leave a truncated file, and
// the file may hold a keyring-fallback token.
func (c *HubConfig) Save() error {
	hubSaveMu.Lock()
	defer hubSaveMu.Unlock()
	path := hubConfigPath()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		log.Printf("[CONFIG] MkdirAll failed: %v", err)
		return err
	}
	data, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		log.Printf("[CONFIG] Marshal failed: %v", err)
		return err
	}
	if err := fsutil.WriteFileAtomic(path, data, 0600); err != nil {
		log.Printf("[CONFIG] Write failed: %v (path=%s)", err, path)
		return err
	}
	log.Printf("[CONFIG] Saved %d channels to %s", len(c.Channels), path)
	return nil
}

func hubConfigPath() string {
	if appData := os.Getenv("APPDATA"); appData != "" {
		return filepath.Join(appData, "chathub", "config.json")
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".config", "chathub", "config.json")
}

// ChannelRef is the parsed form of an entry in HubConfig.Channels. The
// stored format is a plain string for backwards compatibility:
//   - "miwitv"          -> Twitch channel "miwitv"
//   - "yt:@DEmiwitv"    -> YouTube channel handle "@DEmiwitv"
//   - "yt:UCxxxxxxxxxx" -> YouTube channel by UC… ID
//
// Twitch is the default platform when no prefix is present.
type ChannelRef struct {
	Platform string // "twitch" | "youtube"
	Name     string // login (twitch) or handle/UC-id (youtube)
}

func parseChannelRef(s string) ChannelRef {
	s = strings.TrimSpace(s)
	if i := strings.Index(s, ":"); i > 0 && i < 6 {
		prefix := strings.ToLower(s[:i])
		rest := strings.TrimPrefix(strings.TrimSpace(s[i+1:]), "#")
		switch prefix {
		case "yt", "youtube":
			return ChannelRef{Platform: "youtube", Name: rest}
		case "tw", "twitch":
			return ChannelRef{Platform: "twitch", Name: strings.ToLower(rest)}
		}
	}
	return ChannelRef{Platform: "twitch", Name: strings.ToLower(strings.TrimPrefix(s, "#"))}
}

func (c ChannelRef) String() string {
	if c.Platform == "youtube" {
		return "yt:" + c.Name
	}
	return c.Name
}

type App struct {
	ctx         context.Context
	logPath     string // current log file (see applog.Setup)
	cfg         *HubConfig
	mu          sync.Mutex
	irc         *twitch.MultiIRCClient
	send        *twitch.IRCClient
	emotes      *twitch.ThirdPartyEmotes
	badges      *twitch.BadgeRegistry
	botDetector *twitch.BotDetector
	history     *HistoryWriter

	channelEmotesLoaded map[string]bool
	channelIDCache      map[string]string
	liveStatus          map[string]bool

	// ownActive: own channels currently watched as such, keyed like
	// HubConfig.Channels entries. Guarded by mu; see syncOwnChannels.
	ownActive map[string]ChannelRef

	// helixClients: Helix clients for moderation, per Twitch channel.
	// Guarded by mu; see helixFor.
	helixClients map[string]helixEntry

	// channelRoles: what the logged-in user is in each Twitch channel
	// (broadcaster / moderator / VIP). Guarded by mu; see setChannelRole.
	channelRoles map[string]twitch.ChannelRole

	// EventSub connection of the own Twitch channel and the user id it
	// runs for. Guarded by mu; see syncOwnEventSub.
	esCancel context.CancelFunc
	esClient *eventsub.Client
	esUser   string

	// stats counts the chat of the own channels (see recordStats).
	stats *chat.ChatStats

	// YouTube watchers, keyed by channel handle / UC-id. Each watcher
	// runs a LiveDetector + (when live) an InnerTube chat poller. The
	// cancel func tears down both.
	ytWatchers map[string]context.CancelFunc
	// Per-channel reference to the active InnerTube client so we can
	// pull the live stream's SendParams when the user posts. Keyed
	// by the same tab key ("yt:<handle>") emitMessage uses.
	ytClients map[string]*youtube.InnerTubeClient

	// ytLive: the live stream currently detected per YouTube tab key
	// ("yt:@handle") — feeds the tab hover preview. Guarded by mu.
	ytLive map[string]ytLiveInfo

	// twitchEmotes caches Twitch's channel/global emote lists for the
	// emote picker.
	twitchEmotes *twitch.TwitchEmoteCache

	// 7TV cosmetics: a single WebSocket connection subscribes to
	// entitlement.* events for every Twitch channel we know the
	// broadcaster id of, and pushes paint/badge updates down to the
	// frontend so chat messages can render them.
	stv *sevenTV.Client
}

func NewApp() *App {
	// HistoryWriter is initialized HERE rather than later in startup() so
	// it's never nil by the time the Wails bindings are reachable. The
	// frontend's setupEvents() pulls GetInitialState → GetHistory on every
	// configured channel within milliseconds of the runtime being ready,
	// and previously that all raced past the startup-time assignment and
	// returned nil — leaving the chat view permanently empty on restart.
	return &App{
		channelEmotesLoaded: make(map[string]bool),
		channelIDCache:      make(map[string]string),
		liveStatus:          make(map[string]bool),
		ownActive:           make(map[string]ChannelRef),
		helixClients:        make(map[string]helixEntry),
		channelRoles:        make(map[string]twitch.ChannelRole),
		stats:               chat.NewChatStats(),
		ytWatchers:          make(map[string]context.CancelFunc),
		ytClients:           make(map[string]*youtube.InnerTubeClient),
		ytLive:              make(map[string]ytLiveInfo),
		twitchEmotes:        twitch.NewTwitchEmoteCache(),
		history:             NewHistoryWriter(),
	}
}

func (a *App) startup(ctx context.Context) {
	a.ctx = ctx

	// Log into the config dir (always writable), keeping the previous
	// run as chathub.prev.log; next to the exe only as a fallback.
	a.logPath = applog.Setup("chathub", filepath.Dir(hubConfigPath()), exeDir())
	log.Printf("[BOOT] ChatHub v%s started, log: %s", version.Version, a.logPath)

	// Remove leftover <exe>.old from a previous self-update.
	selfupdate.CleanupPrevious()
	syncAutostart()

	// Keep the YouTube cookie session warm in the background. One refresh
	// ~30s after boot validates the saved session and folds in any
	// Set-Cookie updates the YT home page hands back, then a 24h ticker
	// repeats. If Google ever rotates SAPISID server-side we'll pick that
	// up on the next tick instead of waiting for the user to discover a
	// dead send.
	youtube.StartAutoRefresh(ctx, 24*time.Hour)

	a.cfg = loadHubConfig()
	// Twitch access + refresh tokens have moved from config.json into the
	// OS keyring. This call either hydrates them from the keyring if a
	// previous install already migrated, or migrates them in-place from
	// the old config.json fields and wipes them from disk.
	a.migrateTwitchTokensFromConfig()
	log.Printf("[BOOT] Loaded config: channels=%v username=%q tokenLen=%d",
		a.cfg.Channels, a.cfg.Username, len(a.cfg.AccessToken))

	// Set built-in client ID if missing
	if a.cfg.ClientID == "" && defaultClientID != "" {
		_ = a.updateConfig(func(c *HubConfig) { c.ClientID = defaultClientID })
	}

	a.emotes = twitch.NewThirdPartyEmotes()
	go a.emotes.LoadGlobal()

	a.badges = twitch.NewBadgeRegistry()
	go a.loadGlobalBadges()

	// Load the TwitchInsights known-bot list once at boot. The constructor
	// does the HTTP call itself; if it fails we just get an empty detector
	// and nothing gets flagged as a bot.
	a.botDetector = twitch.NewBotDetector()

	// a.history was already initialized in NewApp(). Just log the dir so
	// the startup banner mentions where messages persist.
	log.Printf("[HISTORY] log dir: %s", a.history.HistoryDir())

	a.irc = twitch.NewMultiIRCClient()
	a.irc.OnMessage(func(channel string, msg chat.Message) {
		a.emitMessage(channel, msg)
	})
	a.irc.OnJoinPart(func(channel string, jp chat.UserJoinPart) {
		runtime.EventsEmit(a.ctx, "joinPart", map[string]interface{}{
			"channel":  channel,
			"username": jp.Username,
			"isJoin":   jp.IsJoin,
			"isBot":    a.botDetector.IsBot(jp.Username),
		})
	})
	// Members Twitch lists when we join a channel: seeds the chatter list
	// so lurkers show without waiting for them to write.
	a.irc.OnNames(func(channel string, users []string) {
		list := make([]map[string]interface{}, 0, len(users))
		for _, u := range users {
			list = append(list, map[string]interface{}{
				"login": u,
				"isBot": a.botDetector.IsBot(u),
			})
		}
		runtime.EventsEmit(a.ctx, "chatNames", map[string]interface{}{
			"channel": channel,
			"users":   list,
		})
	})
	// A (re)connect means join/leave events were missed: the frontend
	// drops what it learned from them and waits for the fresh names.
	a.irc.OnConnected(func() {
		runtime.EventsEmit(a.ctx, "ircConnected")
	})
	a.irc.OnSettings(func(channel string, s chat.ChatSettings) {
		runtime.EventsEmit(a.ctx, "settings", map[string]interface{}{
			"channel":  channel,
			"settings": s,
		})
	})
	a.irc.OnSystem(func(channel string, text string) {
		a.emitMessage(channel, chat.Message{
			Platform:  chat.PlatformTwitch,
			Type:      chat.MessageTypeSystem,
			Channel:   channel,
			Timestamp: time.Now(),
			Text:      text,
		})
	})

	go a.irc.Connect(ctx)

	go func() {
		time.Sleep(500 * time.Millisecond)
		for _, raw := range a.cfg.Channels {
			ref := parseChannelRef(raw)
			switch ref.Platform {
			case "youtube":
				a.startYouTubeWatcher(ref.Name)
			default:
				a.irc.JoinChannel(ref.Name)
				go a.loadChannelEmotes(ref.Name)
			}
		}
		a.syncOwnChannels()
	}()

	// Start authenticated client if we have a token
	if au := a.auth(); au.AccessToken != "" && au.Username != "" {
		go a.validateAndConnect()
	}

	// 7TV cosmetics: one WS connection, channels subscribed lazily as
	// we resolve their broadcaster ids in resolveChannelID().
	a.stv = sevenTV.NewClient(ctx, func(c sevenTV.Cosmetic) {
		runtime.EventsEmit(a.ctx, "sevenTVCosmetic", map[string]interface{}{
			"userID":    c.UserID,
			"paintCSS":  c.PaintCSS,
			"badgeURL":  c.BadgeURL,
			"badgeName": c.BadgeName,
		})
	})
	a.stv.Start()

	// Live status poller (every 60s)
	go a.liveStatusLoop()

	// Token auto-refresh (every hour, like StreamerChat)
	go a.tokenRefreshLoop()

	runtime.EventsEmit(a.ctx, "ready", a.GetInitialState())
}

// twitchAuth is a consistent snapshot of the Twitch login. Bound methods
// and background loops (live poll, token refresh, login) run on their own
// goroutines, so the login fields are only read through auth() and only
// written under a.mu.
type twitchAuth struct {
	ClientID, AccessToken, RefreshToken, Username, UserID string
}

func (a *App) auth() twitchAuth {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.authLocked()
}

func (a *App) authLocked() twitchAuth {
	return twitchAuth{
		ClientID:     a.cfg.ClientID,
		AccessToken:  a.cfg.AccessToken,
		RefreshToken: a.cfg.RefreshToken,
		Username:     a.cfg.Username,
		UserID:       a.cfg.UserID,
	}
}

// updateConfig applies fn to the config and saves it, both under a.mu
// (Save marshals the whole config, so it must not run while another
// goroutine changes it).
func (a *App) updateConfig(fn func(c *HubConfig)) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	fn(a.cfg)
	return a.cfg.Save()
}

// validateAndConnect validates the saved token, refreshes if needed, then connects.
// Resilient: only logs out if we get an explicit "token expired" error from Twitch.
// Network errors / timeouts keep the saved login state.
func (a *App) validateAndConnect() {
	au := a.auth()
	if au.AccessToken == "" {
		log.Printf("[AUTH] No access token in config")
		return
	}
	log.Printf("[AUTH] Validating saved token for user=%s", au.Username)
	info, err := twitch.ValidateToken(au.AccessToken)
	if err == nil {
		log.Printf("[AUTH] Token valid for %s, proactively refreshing for the session", info.Login)
		if info.Login != "" {
			_ = a.updateConfig(func(c *HubConfig) { c.Username, c.UserID = info.Login, info.UserID })
		}
		// Even when the token validates we kick off one refresh up-front so
		// the new session starts with a token that won't expire mid-use just
		// because the user opened the app right before its TTL elapsed.
		// Failure here is non-fatal — the existing token is still usable.
		if au.RefreshToken != "" {
			_ = a.refreshTokenSync()
		}
		a.syncOwnChannels()
		a.connectSendClient()
		return
	}

	// Only refresh when Twitch actively rejected the token (400/401).
	// Network errors / timeouts / 5xx keep the saved login.
	if !twitch.IsTokenRejected(err) {
		log.Printf("[AUTH] Validate failed (network/server?), keeping saved login: %v", err)
		// Try to connect anyway - the IRC supervisor will handle real auth failures
		a.connectSendClient()
		return
	}

	log.Printf("[AUTH] Token expired, refreshing...")
	if !a.refreshTokenSync() {
		log.Printf("[AUTH] Refresh failed, user must re-login")
		runtime.EventsEmit(a.ctx, "authExpired", nil)
		return
	}

	// Verify the new token
	if newInfo, vErr := twitch.ValidateToken(a.auth().AccessToken); vErr == nil {
		_ = a.updateConfig(func(c *HubConfig) { c.Username, c.UserID = newInfo.Login, newInfo.UserID })
		log.Printf("[AUTH] Re-authenticated as %s", newInfo.Login)
	}
	a.syncOwnChannels()
	a.connectSendClient()
}

// refreshTokenSync refreshes the access token using the refresh token.
// Returns true on success.
func (a *App) refreshTokenSync() bool {
	au := a.auth()
	if au.RefreshToken == "" || au.ClientID == "" {
		return false
	}
	token, err := twitch.RefreshAccessToken(au.ClientID, "", au.RefreshToken)
	if err != nil {
		log.Printf("[AUTH] Refresh error: %v", err)
		return false
	}
	// Only store the result if the login is still the one we refreshed:
	// after a logout or a new login meanwhile, writing it back would undo
	// that.
	a.mu.Lock()
	if a.cfg.RefreshToken != au.RefreshToken {
		a.mu.Unlock()
		log.Printf("[AUTH] Login changed during refresh — discarding refreshed tokens")
		return false
	}
	a.cfg.AccessToken = token.AccessToken
	a.cfg.RefreshToken = token.RefreshToken
	if a.esClient != nil {
		// EventSub captured the old token when it was started.
		a.esClient.SetAccessToken(token.AccessToken)
	}
	a.mu.Unlock()
	a.saveTwitchTokens()
	log.Printf("[AUTH] Token refreshed successfully")
	return true
}

// tokenRefreshLoop refreshes the access token every 30 minutes. Twitch's
// access tokens can live as little as ~1h (and sometimes less), so a 60min
// cadence used to leave a window where the token expired between ticks and
// the user got disconnected. 30min gives a comfortable safety margin while
// staying well below any rate-limit ceiling.
func (a *App) tokenRefreshLoop() {
	ticker := time.NewTicker(30 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-a.ctx.Done():
			return
		case <-ticker.C:
		}
		if au := a.auth(); au.AccessToken == "" || au.RefreshToken == "" {
			continue
		}
		if a.refreshTokenSync() {
			// Reconnect send client with fresh token
			a.mu.Lock()
			if a.send != nil {
				a.send.Disconnect()
				a.send = nil
			}
			a.mu.Unlock()
			a.connectSendClient()
		}
	}
}

// connectSendClient creates an authenticated IRC client that joins all
// tracked channels so we can send to any of them.
func (a *App) connectSendClient() {
	a.mu.Lock()
	if a.send != nil {
		a.send.Disconnect()
	}
	// Filter to Twitch-only channels — YouTube/other-platform entries in
	// cfg.Channels would otherwise poison the IRC JOIN list and silently
	// break sending to every channel.
	// Own channels are watched without being in cfg.Channels.
	var twitchChans []string
	for _, raw := range a.watchedChannelsLocked() {
		if parseChannelRef(raw).Platform == "twitch" {
			twitchChans = append(twitchChans, parseChannelRef(raw).Name)
		}
	}
	if len(twitchChans) == 0 {
		a.send = nil
		a.mu.Unlock()
		return
	}
	primary := twitchChans[0]
	// Send-only: chathub reads chat through a.irc (MultiIRCClient). The
	// full client's event channels were never drained here, so after ~256
	// events its parser blocked and the connection silently died.
	au := a.authLocked()
	send := twitch.NewSendOnlyIRCClient(au.Username, au.AccessToken, primary, twitchChans[1:]...)
	send.OnRole(a.setChannelRole)
	a.send = send
	a.mu.Unlock()

	log.Printf("[SEND] connecting IRC for user=%s, channels=%v", au.Username, twitchChans)
	go func() {
		// gempir's Connect() blocks and auto-reconnects internally. If it
		// returns, the supervision is over (intentional Disconnect or
		// terminal failure) and a.send is now a zombie. Null it out so
		// the next SendMessage triggers a lazy reconnect via the path in
		// SendMessage itself.
		if err := send.Connect(); err != nil {
			log.Printf("[SEND] connect returned with error: %v — clearing zombie sender", err)
		} else {
			log.Printf("[SEND] connect returned cleanly — clearing zombie sender")
		}
		a.mu.Lock()
		if a.send == send {
			a.send = nil
		}
		a.mu.Unlock()
	}()
}

// liveStatusLoop polls Twitch every 60s for live status of all channels.
// YouTube (and any other non-Twitch) channels are skipped — their live
// state is owned by the per-channel LiveDetector and would otherwise be
// overwritten with `false` here because Helix /streams returns 400 for a
// "yt:@..." login, wiping the live indicator the detector just set.
func (a *App) liveStatusLoop() {
	check := func() {
		a.mu.Lock()
		chans := a.watchedChannelsLocked()
		a.mu.Unlock()

		for _, raw := range chans {
			ref := parseChannelRef(raw)
			if ref.Platform != "twitch" {
				continue
			}
			ch := ref.Name
			isLive, ok := a.checkLive(ch)
			if !ok {
				continue // network/API error: keep the last known state
			}
			a.mu.Lock()
			prev, had := a.liveStatus[ch]
			a.liveStatus[ch] = isLive
			a.mu.Unlock()
			if !had || prev != isLive {
				runtime.EventsEmit(a.ctx, "liveStatus", map[string]interface{}{
					"channel": ch,
					"live":    isLive,
				})
				a.syncOwnEventSub()
			}
		}
	}

	check()
	ticker := time.NewTicker(60 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-a.ctx.Done():
			return
		case <-ticker.C:
			check()
		}
	}
}

// checkLive uses official Helix /streams endpoint. Requires user access token.
// checkLive reports whether channel is live. ok is false when the check
// itself failed (network error, Twitch 5xx): callers must then keep the
// last known state instead of flipping the channel to offline, which
// would hide every tab under "only live" during a short outage.
func (a *App) checkLive(channel string) (live, ok bool) {
	info := a.fetchStreamInfo(channel)
	if info == nil {
		return false, false
	}
	return info["live"] == true, true
}

// fetchStreamInfo returns nil on error / not-logged-in, otherwise a map with
// the full Helix /streams response fields the frontend needs to render a
// "channel is live: <title> · <game> · <viewers> · <uptime>" banner.
// {live, title, gameName, viewerCount, startedAt, thumbnailUrl} — empty
// values (e.g. live=false) when the channel is offline.
func (a *App) fetchStreamInfo(channel string) map[string]interface{} {
	au := a.auth()
	if au.AccessToken == "" || au.ClientID == "" {
		return map[string]interface{}{"live": false}
	}
	req, err := http.NewRequest("GET", "https://api.twitch.tv/helix/streams?user_login="+url.QueryEscape(channel), nil)
	if err != nil {
		log.Printf("[LIVE] %s: request build error: %v", channel, err)
		return nil
	}
	req.Header.Set("Client-Id", au.ClientID)
	req.Header.Set("Authorization", "Bearer "+au.AccessToken)

	resp, err := helixHTTPClient.Do(req)
	if err != nil {
		log.Printf("[LIVE] %s: http error: %v", channel, err)
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		log.Printf("[LIVE] %s: status=%d", channel, resp.StatusCode)
		return nil
	}
	var data struct {
		Data []struct {
			ID           string `json:"id"`
			UserName     string `json:"user_name"`
			GameName     string `json:"game_name"`
			Title        string `json:"title"`
			ViewerCount  int    `json:"viewer_count"`
			StartedAt    string `json:"started_at"`
			ThumbnailURL string `json:"thumbnail_url"`
			Language     string `json:"language"`
		} `json:"data"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&data); err != nil {
		log.Printf("[LIVE] %s: decode error: %v", channel, err)
		return nil
	}
	if len(data.Data) == 0 {
		log.Printf("[LIVE] %s: live=false", channel)
		return map[string]interface{}{"live": false}
	}
	s := data.Data[0]
	log.Printf("[LIVE] %s: live=true viewers=%d game=%q", channel, s.ViewerCount, s.GameName)
	return map[string]interface{}{
		"live":         true,
		"title":        s.Title,
		"gameName":     s.GameName,
		"viewerCount":  s.ViewerCount,
		"startedAt":    s.StartedAt,
		"thumbnailUrl": s.ThumbnailURL,
		"language":     s.Language,
	}
}

// GetChannelChatters tries Helix /chat/chatters to fetch the full live
// viewer list for the given channel. The endpoint requires that the
// authenticated user is the broadcaster or a moderator of the channel
// (moderator:read:chatters scope) — for any other channel Twitch returns
// 401 / 403 and we just return an empty list so the frontend falls back
// to the locally-tracked chatter list.
func (a *App) GetChannelChatters(channel string) map[string]interface{} {
	out := map[string]interface{}{"users": []string{}, "source": "none"}
	au := a.auth()
	if au.AccessToken == "" || au.ClientID == "" || au.UserID == "" {
		return out
	}
	channel = strings.ToLower(strings.TrimPrefix(channel, "#"))
	broadcasterID := a.resolveChannelID(channel)
	if broadcasterID == "" {
		return out
	}
	url := fmt.Sprintf("https://api.twitch.tv/helix/chat/chatters?broadcaster_id=%s&moderator_id=%s&first=1000",
		broadcasterID, au.UserID)
	req, err := http.NewRequest("GET", url, nil)
	if err != nil {
		return out
	}
	req.Header.Set("Client-Id", au.ClientID)
	req.Header.Set("Authorization", "Bearer "+au.AccessToken)
	resp, err := helixHTTPClient.Do(req)
	if err != nil {
		log.Printf("[CHATTERS] %s: http error: %v", channel, err)
		return out
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		// 401/403 just means we're not a mod of that channel; not an error.
		log.Printf("[CHATTERS] %s: status=%d (not a mod of this channel?)", channel, resp.StatusCode)
		return out
	}
	var data struct {
		Data []struct {
			UserLogin string `json:"user_login"`
		} `json:"data"`
		Total int `json:"total"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&data); err != nil {
		log.Printf("[CHATTERS] %s: decode error: %v", channel, err)
		return out
	}
	users := make([]map[string]interface{}, 0, len(data.Data))
	logins := make([]string, 0, len(data.Data))
	for _, c := range data.Data {
		if c.UserLogin == "" {
			continue
		}
		isBot := false
		if a.botDetector != nil {
			isBot = a.botDetector.IsBot(c.UserLogin)
		}
		users = append(users, map[string]interface{}{
			"login": c.UserLogin,
			"isBot": isBot,
		})
		logins = append(logins, c.UserLogin)
	}
	log.Printf("[CHATTERS] %s: helix returned %d (total=%d)", channel, len(logins), data.Total)
	// `users` is the new richer shape; `logins` kept for backwards
	// compatibility with the v0.2.24 frontend during rolling updates.
	out["users"] = logins
	out["chatters"] = users
	out["total"] = data.Total
	out["source"] = "helix"
	return out
}

// GetStreamInfo is a frontend-bound version of fetchStreamInfo so the UI
// can refresh the active channel's meta bar on tab-switch and periodically.
func (a *App) GetStreamInfo(channel string) map[string]interface{} {
	if channel == "" {
		return map[string]interface{}{"live": false}
	}
	info := a.fetchStreamInfo(strings.ToLower(strings.TrimPrefix(channel, "#")))
	if info == nil {
		return map[string]interface{}{"live": false, "error": "fetch failed"}
	}
	return info
}

func (a *App) shutdown(_ context.Context) {
	if a.history != nil {
		a.history.Close()
	}
}

// GetHistory returns the last messages for a channel (called by frontend on tab open).
func (a *App) GetHistory(channel string, limit int) []map[string]interface{} {
	log.Printf("[HISTORY] GetHistory called for channel=%q limit=%d", channel, limit)
	if a.history == nil {
		log.Printf("[HISTORY] GetHistory bailing — a.history nil")
		return nil
	}
	if limit <= 0 || limit > 1000 {
		limit = MaxHistoryLines
	}
	return a.history.Load(channel, limit)
}

// ClearHistory deletes the log file for a channel.
func (a *App) ClearHistory(channel string) string {
	if a.history == nil {
		return ""
	}
	if err := a.history.Clear(channel); err != nil {
		return err.Error()
	}
	return ""
}

func (a *App) emitMessage(channel string, msg chat.Message) {
	if a.ctx == nil {
		return
	}
	// Twitch marks authorized chatbots with a badge: remember them, so the
	// user list and the stats treat them as bots from now on.
	if a.botDetector != nil && msg.Platform == chat.PlatformTwitch && twitch.HasChatBotBadge(msg.Badges) {
		a.botDetector.Learn(msg.Username)
	}
	a.recordStats(channel, msg)
	m := a.chatToMap(channel, msg)
	// Persist chat-like messages plus moderation tombstones; Append
	// filters by type (see historyPersistTypes) and skips system /
	// join / part noise.
	if a.history != nil {
		a.history.Append(channel, m)
	}
	// 7TV cosmetics lookup: kick off a one-shot HTTP fetch for any
	// Twitch user we haven't queried yet so paint/badge entitlements
	// land even when the EventAPI WebSocket doesn't push them. The
	// stv client dedupes per-user so a chat burst doesn't fire many
	// requests, and the result emits the same "sevenTVCosmetic" event
	// the WS path uses.
	if a.stv != nil && msg.Platform == chat.PlatformTwitch && msg.UserID != "" {
		a.stv.LookupUser(msg.UserID)
	}
	runtime.EventsEmit(a.ctx, "chat", m)
}

func (a *App) chatToMap(channel string, msg chat.Message) map[string]interface{} {
	ts := msg.Timestamp
	if ts.IsZero() {
		ts = time.Now()
	}

	emoteRanges := make([]map[string]interface{}, 0, len(msg.TwitchEmoteRanges))
	for _, e := range msg.TwitchEmoteRanges {
		emoteRanges = append(emoteRanges, map[string]interface{}{
			"id":    e.ID,
			"name":  e.Name,
			"start": e.Start,
			"end":   e.End,
		})
	}

	gifs := make([]map[string]interface{}, 0, len(msg.Gifs))
	for _, g := range msg.Gifs {
		gifs = append(gifs, map[string]interface{}{
			"start": g.Start,
			"end":   g.End,
			"id":    g.ID,
			"url":   g.URL,
		})
	}

	badges := make([]map[string]string, 0, len(msg.Badges))
	for _, b := range msg.Badges {
		badges = append(badges, map[string]string{
			"name":    b.Name,
			"version": b.Version,
		})
	}

	typeStr := "chat"
	switch msg.Type {
	case chat.MessageTypeJoin:
		typeStr = "join"
	case chat.MessageTypePart:
		typeStr = "part"
	case chat.MessageTypeSub:
		typeStr = "sub"
	case chat.MessageTypeGiftSub:
		typeStr = "giftsub"
	case chat.MessageTypeRaid:
		typeStr = "raid"
	case chat.MessageTypeBan:
		typeStr = "ban"
	case chat.MessageTypeTimeout:
		typeStr = "timeout"
	case chat.MessageTypeDeletedMessage:
		typeStr = "deleted"
	case chat.MessageTypeClearChat:
		typeStr = "clearchat"
	case chat.MessageTypeAnnouncement:
		typeStr = "announcement"
	case chat.MessageTypeWatchStreak:
		typeStr = "watchstreak"
	case chat.MessageTypeRedemption:
		typeStr = "redemption"
	case chat.MessageTypeSystem:
		typeStr = "system"
	}

	return map[string]interface{}{
		"id":               msg.ID,
		"platform":         string(msg.Platform),
		"channel":          channel,
		"type":             typeStr,
		"timestamp":        ts.UnixMilli(),
		"userId":           msg.UserID,
		"username":         msg.Username,
		"displayName":      msg.DisplayName,
		"color":            msg.Color,
		"isMod":            msg.IsMod,
		"isVIP":            msg.IsVIP,
		"isSub":            msg.IsSub,
		"isBroadcaster":    msg.IsBroadcaster,
		"isBot":            a.botDetector != nil && msg.Platform == chat.PlatformTwitch && a.botDetector.IsBot(msg.Username),
		"text":             msg.Text,
		"twitchEmotes":     emoteRanges,
		"gifs":             gifs,
		"badges":           badges,
		"bits":             msg.Bits,
		"targetUsername":   msg.TargetUsername,
		"sourceChannel":    msg.SourceChannel,
		"isSharedChat":     msg.IsSharedChat,
		"firstMsg":         msg.IsFirstMessage,
		"returningChatter": msg.IsReturningChatter,
		"streak":           msg.StreakCount,
		"rewardTitle":      msg.RewardTitle,
		"rewardCost":       msg.RewardCost,
		"rewardId":         msg.RewardID,
		"highlighted":      msg.IsHighlighted,
		"replyParentId":    msg.ReplyParentID,
		"replyParentUser":  msg.ReplyParentUser,
		"replyParentBody":  msg.ReplyParentBody,
		"subTier":          msg.SubTier,
		"subPrime":         msg.SubPrime,
		"subMonths":        msg.SubMonths,
		"giftCount":        msg.GiftCount,
		"powerUp":          msg.PowerUp,
		"animationId":      msg.AnimationID,
	}
}

func (a *App) loadChannelEmotes(channel string) {
	a.mu.Lock()
	if a.channelEmotesLoaded[channel] {
		a.mu.Unlock()
		return
	}
	a.mu.Unlock()

	// Wait briefly for auth + a non-empty userID. Without this, channels
	// added at boot may try to resolve before the auth flow finishes; the
	// load would silently no-op and never retry.
	var userID string
	for range 30 {
		au := a.auth()
		if au.AccessToken != "" && au.ClientID != "" {
			userID = a.resolveChannelID(channel)
			if userID != "" {
				break
			}
		}
		time.Sleep(1 * time.Second)
	}
	if userID == "" {
		log.Printf("[BADGES] channel %s skipped (no auth / could not resolve user id)", channel)
		return
	}
	// Channel emotes only — globals are loaded once at startup.
	a.emotes.LoadChannel(userID)
	au := a.auth()
	if err := a.badges.LoadChannel(userID, au.ClientID, au.AccessToken); err != nil {
		log.Printf("[BADGES] channel badge load failed for %s: %v", channel, err)
		return
	}
	log.Printf("[BADGES] loaded channel badges for %s", channel)

	a.mu.Lock()
	a.channelEmotesLoaded[channel] = true
	a.mu.Unlock()

	// Notify the frontend so it can drop its per-channel badge cache entries
	// for this channel and re-render. Without this, any badge URLs the
	// frontend cached during the window before LoadChannel completed would
	// remain (incorrectly) pointing at the global fallback artwork.
	if a.ctx != nil {
		runtime.EventsEmit(a.ctx, "badgesReady", map[string]interface{}{
			"channel": channel,
		})
	}
}

// loadGlobalBadges retries until access token is available, then loads global badges.
func (a *App) loadGlobalBadges() {
	for range 30 { // try for up to 30 seconds
		au := a.auth()
		if au.AccessToken != "" && au.ClientID != "" {
			if err := a.badges.LoadGlobal(au.ClientID, au.AccessToken); err == nil {
				log.Printf("[BADGES] loaded %d global badge sets", a.badges.Count())
				return
			} else {
				log.Printf("[BADGES] global badge load failed: %v", err)
				return
			}
		}
		time.Sleep(1 * time.Second)
	}
	log.Printf("[BADGES] skipped (not logged in)")
}

// resolveChannelID uses Helix /users (requires auth). Returns empty if not authenticated.
func (a *App) resolveChannelID(channel string) string {
	a.mu.Lock()
	if id, ok := a.channelIDCache[channel]; ok {
		a.mu.Unlock()
		return id
	}
	a.mu.Unlock()

	au := a.auth()
	if au.AccessToken == "" || au.ClientID == "" {
		return ""
	}

	req, err := http.NewRequest("GET", "https://api.twitch.tv/helix/users?login="+url.QueryEscape(channel), nil)
	if err != nil {
		return ""
	}
	req.Header.Set("Client-Id", au.ClientID)
	req.Header.Set("Authorization", "Bearer "+au.AccessToken)
	resp, err := helixHTTPClient.Do(req)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return ""
	}

	var data struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&data); err != nil {
		return ""
	}
	if len(data.Data) == 0 {
		return ""
	}
	id := data.Data[0].ID
	a.mu.Lock()
	a.channelIDCache[channel] = id
	stv := a.stv
	a.mu.Unlock()
	// Subscribe to 7TV cosmetics for this channel the moment we know
	// its broadcaster id. stv may be nil if startup is still wiring;
	// AddChannel queues the host id either way.
	if stv != nil {
		stv.AddChannel(id)
	}
	return id
}

// === Frontend-bound methods ===

// AddChannel adds a channel to the watched list. Accepts either:
//   - "name"            (twitch, legacy)
//   - "yt:@handle"      (youtube via handle)
//   - explicit platform via the 2-arg AddChannelOn method
func (a *App) AddChannel(channel string) string {
	ref := parseChannelRef(channel)
	if ref.Name == "" {
		return "empty channel"
	}
	if ref.Platform == "twitch" && !platform.IsTwitchLogin(ref.Name) {
		return "invalid Twitch channel name: " + ref.Name
	}
	a.addChannelRef(ref)
	return ""
}

// AddChannelOn is the explicit 2-arg variant called from the platform-aware
// add-channel modal. platform is "twitch" or "youtube".
func (a *App) AddChannelOn(platform, name string) string {
	if name == "" {
		return "empty channel"
	}
	platform = strings.ToLower(strings.TrimSpace(platform))
	if platform != "youtube" && platform != "twitch" {
		platform = "twitch"
	}
	ref := ChannelRef{Platform: platform, Name: strings.TrimSpace(strings.TrimPrefix(name, "#"))}
	if platform == "twitch" {
		ref.Name = strings.ToLower(ref.Name)
		if !isTwitchLogin(ref.Name) {
			return "invalid Twitch channel name: " + ref.Name
		}
	}
	if ref.Name == "" {
		return "empty channel"
	}
	a.addChannelRef(ref)
	return ""
}

// isTwitchLogin is platform.IsTwitchLogin, reachable where a parameter
// named "platform" shadows the package.
var isTwitchLogin = platform.IsTwitchLogin

// addChannelRef stores ref (if new) and starts watching it. Check and
// append happen under a.mu: two quick Add clicks used to both pass the
// duplicate check and store the channel twice.
func (a *App) addChannelRef(ref ChannelRef) {
	stored := ref.String()
	a.mu.Lock()
	for _, c := range a.cfg.Channels {
		if c == stored {
			a.mu.Unlock()
			return
		}
	}
	a.cfg.Channels = append(a.cfg.Channels, stored)
	a.cfg.Save()
	a.mu.Unlock()
	a.startChannelWatcher(ref)
}

// startChannelWatcher wires up the platform-specific subscriptions for a
// newly added channel ref (Twitch IRC join, YouTube live-detect, etc.).
func (a *App) startChannelWatcher(ref ChannelRef) {
	switch ref.Platform {
	case "youtube":
		go a.startYouTubeWatcher(ref.Name)
	default:
		a.irc.JoinChannel(ref.Name)
		a.mu.Lock()
		sender := a.send
		a.mu.Unlock()
		if sender != nil {
			sender.Join(ref.Name)
		}
		go a.loadChannelEmotes(ref.Name)
		go a.checkAndEmitLive(ref.Name)
	}
}

// startYouTubeWatcher spawns a LiveDetector for `handle` (the YT @handle
// or UC… id). When the channel goes live it spins up an InnerTube chat
// poller; when it goes offline it tears the poller down. Idempotent —
// calling again with the same handle is a no-op.
func (a *App) startYouTubeWatcher(handle string) {
	a.mu.Lock()
	if _, exists := a.ytWatchers[handle]; exists {
		a.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(a.ctx)
	a.ytWatchers[handle] = cancel
	a.mu.Unlock()

	// Tab key on the frontend side. Matches the stored ref so add / live
	// status / chat events all line up.
	tabKey := "yt:" + handle

	var chatCancel context.CancelFunc
	emitLive := func(live bool) {
		runtime.EventsEmit(a.ctx, "liveStatus", map[string]interface{}{
			"channel": tabKey,
			"live":    live,
		})
	}

	detector := youtube.NewLiveDetector(
		handle,
		func(info youtube.LiveStreamInfo) {
			log.Printf("[YT] %s live: %s (video=%s)", handle, info.Title, info.VideoID)
			a.mu.Lock()
			a.ytLive[tabKey] = ytLiveInfo{VideoID: info.VideoID, Title: info.Title, Since: time.Now()}
			a.mu.Unlock()
			emitLive(true)
			a.emitMessage(tabKey, chat.Message{
				Platform:  chat.PlatformYouTube,
				Type:      chat.MessageTypeSystem,
				Channel:   tabKey,
				Timestamp: time.Now(),
				Text:      fmt.Sprintf("YouTube stream detected: %s", info.Title),
			})
			// Wire up an InnerTube chat reader for this stream.
			chatCtx, cc := context.WithCancel(ctx)
			a.mu.Lock()
			if chatCancel != nil {
				chatCancel()
			}
			chatCancel = cc
			a.mu.Unlock()
			ytClient := youtube.NewInnerTubeClient(info.VideoID)
			// Attach cookies (best-effort) so the initial page render
			// includes the sendLiveChatMessageEndpoint — otherwise
			// SendParams() stays empty and posting fails with a
			// misleading "sub-only" error.
			if creds, err := youtube.LoadLoginCookies(); err == nil && creds.Valid() {
				ytClient.SetCookies(creds)
			}
			a.mu.Lock()
			a.ytClients[tabKey] = ytClient
			a.mu.Unlock()
			go func() {
				for {
					select {
					case <-chatCtx.Done():
						a.mu.Lock()
						if a.ytClients[tabKey] == ytClient {
							delete(a.ytClients, tabKey)
						}
						a.mu.Unlock()
						return
					case msg := <-ytClient.Messages():
						msg.Channel = tabKey
						a.emitMessage(tabKey, msg)
					case e := <-ytClient.Errors():
						log.Printf("[YT] %s: %v", handle, e)
					}
				}
			}()
			go func() {
				_ = ytClient.ConnectWithRetry(chatCtx, func(err error, wait time.Duration) {
					log.Printf("[YT] %s: connect failed, retrying in %s: %v", handle, wait, err)
				})
			}()
		},
		func() {
			log.Printf("[YT] %s went offline", handle)
			a.mu.Lock()
			delete(a.ytLive, tabKey)
			a.mu.Unlock()
			emitLive(false)
			a.mu.Lock()
			if chatCancel != nil {
				chatCancel()
				chatCancel = nil
			}
			a.mu.Unlock()
			a.emitMessage(tabKey, chat.Message{
				Platform:  chat.PlatformYouTube,
				Type:      chat.MessageTypeSystem,
				Channel:   tabKey,
				Timestamp: time.Now(),
				Text:      "YouTube stream ended",
			})
		},
	)
	go detector.Start(ctx)
}

// stopYouTubeWatcher tears down a previously-started watcher.
func (a *App) stopYouTubeWatcher(handle string) {
	a.mu.Lock()
	cancel := a.ytWatchers[handle]
	delete(a.ytWatchers, handle)
	delete(a.ytLive, "yt:"+handle)
	a.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// checkAndEmitLive runs a single Helix live check for `channel` and emits a
// liveStatus event to the frontend. Used both by liveStatusLoop and by
// AddChannel so newly-added channels show their live dot immediately.
func (a *App) checkAndEmitLive(channel string) {
	isLive, ok := a.checkLive(channel)
	if !ok {
		return
	}
	a.mu.Lock()
	a.liveStatus[channel] = isLive
	a.mu.Unlock()
	a.syncOwnEventSub()
	if a.ctx != nil {
		runtime.EventsEmit(a.ctx, "liveStatus", map[string]interface{}{
			"channel": channel,
			"live":    isLive,
		})
	}
}

func (a *App) RemoveChannel(channel string) {
	ref := parseChannelRef(channel)
	stored := ref.String()
	a.mu.Lock()
	newList := make([]string, 0, len(a.cfg.Channels))
	for _, c := range a.cfg.Channels {
		if c != stored && c != channel {
			newList = append(newList, c)
		}
	}
	a.cfg.Channels = newList
	a.cfg.Save()
	_, own := a.ownActive[stored]
	a.mu.Unlock()
	if own {
		return // still watched as the user's own channel
	}
	a.stopChannelWatcher(ref)
}

// stopChannelWatcher undoes startChannelWatcher.
func (a *App) stopChannelWatcher(ref ChannelRef) {
	switch ref.Platform {
	case "youtube":
		a.stopYouTubeWatcher(ref.Name)
	default:
		a.irc.PartChannel(ref.Name)
		a.mu.Lock()
		delete(a.liveStatus, ref.Name)
		a.mu.Unlock()
	}
}

// GetChannels returns the raw stored entries (so existing autocompletes /
// reorder still work) plus a parallel structured list for the platform-aware
// UI in the frontend.
func (a *App) GetChannels() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]string(nil), a.cfg.Channels...)
}

// GetChannelsDetailed returns each tracked channel with its platform so the
// frontend can render the right pill / route the right send target.
func (a *App) GetChannelsDetailed() []map[string]string {
	a.mu.Lock()
	defer a.mu.Unlock()
	out := make([]map[string]string, 0, len(a.cfg.Channels))
	for _, c := range a.cfg.Channels {
		ref := parseChannelRef(c)
		out = append(out, map[string]string{
			"raw":      c,
			"platform": ref.Platform,
			"name":     ref.Name,
		})
	}
	return out
}

// SetChannelOrder accepts a reordered list of channel names (must contain the
// same set of channels currently tracked) and persists the new order.
// Unknown channels are ignored; missing channels are appended at the end so
// nothing disappears from a race.
func (a *App) SetChannelOrder(order []string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	existing := make(map[string]bool, len(a.cfg.Channels))
	for _, c := range a.cfg.Channels {
		existing[c] = true
	}
	seen := make(map[string]bool, len(order))
	newList := make([]string, 0, len(a.cfg.Channels))
	for _, c := range order {
		// Normalise like stored entries: Twitch names lower-cased, YouTube
		// handles / UC… ids keep their case. Lower-casing everything made
		// every YouTube tab miss the lookup and jump to the end.
		c = parseChannelRef(c).String()
		if !existing[c] || seen[c] {
			continue
		}
		seen[c] = true
		newList = append(newList, c)
	}
	for _, c := range a.cfg.Channels {
		if !seen[c] {
			newList = append(newList, c)
		}
	}
	a.cfg.Channels = newList
	a.cfg.Save()
}

// LookupBadge returns the URL for a Twitch badge in the context of `channel`.
// Channel-specific badge artwork (sub tiers, custom badges) wins over the
// global default. Pass an empty channel to get the global badge only.
func (a *App) LookupBadge(channel, setID, version string) string {
	if a.badges == nil {
		return ""
	}
	var userID string
	if channel != "" {
		// Synchronously ensure the channel's userID is cached. resolveChannelID
		// is cheap (no-op if cached). Without this, the first lookups after a
		// fresh boot fall back to global because channelIDCache is racing the
		// loadChannelEmotes goroutine.
		userID = a.resolveChannelID(channel)
	}
	return a.badges.Lookup(userID, setID, version)
}

// LookupEmote resolves a 7TV/BTTV/FFZ emote as seen in `channel`'s chat:
// that channel's emotes first, then globals. Only the cached channel id is
// used (no Helix call per word); until it is known, globals only — the
// frontend flushes its "not an emote" cache on badgesReady, which fires
// after the channel's emotes are loaded.
func (a *App) LookupEmote(channel, name string) map[string]interface{} {
	if a.emotes == nil {
		return nil
	}
	var broadcasterID string
	if ref := parseChannelRef(channel); ref.Platform == "twitch" {
		a.mu.Lock()
		broadcasterID = a.channelIDCache[ref.Name]
		a.mu.Unlock()
	}
	info, ok := a.emotes.LookupIn(broadcasterID, name)
	if !ok {
		return nil
	}
	url := info.URL()
	return map[string]interface{}{
		"provider": int(info.Provider),
		"id":       info.ID,
		"animated": info.Animated,
		"url":      url,
	}
}

func (a *App) SetHighlights(keywords []string) {
	_ = a.updateConfig(func(c *HubConfig) { c.Highlights = keywords })
}

func (a *App) GetHighlights() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]string(nil), a.cfg.Highlights...)
}

func (a *App) SetTheme(theme string) {
	_ = a.updateConfig(func(c *HubConfig) { c.Theme = theme })
}

func (a *App) SetOnlyShowLive(only bool) {
	_ = a.updateConfig(func(c *HubConfig) { c.OnlyShowLive = only })
}

// SetUserList shows or hides the user list next to the chat.
func (a *App) SetUserList(show bool) {
	_ = a.updateConfig(func(c *HubConfig) { c.UserList = show })
}

// Split view limits: neither chat may get narrower than splitRatioMin of
// the window, so both stay readable.
const (
	splitRatioDefault = 0.5
	splitRatioMin     = 0.2
	splitRatioMax     = 0.8
)

// clampSplitRatio maps an unset or out-of-range split ratio into
// [splitRatioMin, splitRatioMax]; unset (0) and NaN give the default.
func clampSplitRatio(r float64) float64 {
	switch {
	case r == 0 || r != r:
		return splitRatioDefault
	case r < splitRatioMin:
		return splitRatioMin
	case r > splitRatioMax:
		return splitRatioMax
	}
	return r
}

// SetSplitView persists the split view: the two channels shown side by
// side and the left chat's width share. Two empty names close the split
// (the ratio is kept for the next one). The frontend checks at startup
// that both channels still exist.
func (a *App) SetSplitView(left, right string, ratio float64) {
	if left == "" || right == "" || left == right {
		left, right = "", ""
	}
	_ = a.updateConfig(func(c *HubConfig) {
		c.SplitLeft, c.SplitRight = left, right
		c.SplitRatio = clampSplitRatio(ratio)
	})
}

// SetLiveNotifications enables/disables the "channel went live" notice.
func (a *App) SetLiveNotifications(enabled bool) {
	_ = a.updateConfig(func(c *HubConfig) { c.MuteLiveNotifications = !enabled })
}

// windowTitle must match options.App.Title in main.go (used to find the
// window for taskbar flashing).
const windowTitle = "ChatHub"

// FlashTaskbar flashes ChatHub's taskbar button (Windows) until the window
// is focused. Called by the frontend for live notifications while the app
// is in the background. No-op on other platforms.
func (a *App) FlashTaskbar() {
	if err := platform.FlashTaskbar(windowTitle); err != nil {
		log.Printf("[NOTIFY] taskbar flash: %v", err)
	}
}

// SetLocale stores the chosen UI locale ("en" or "de"). Frontend reads it
// back via GetInitialState. Empty or unknown values default to "en".
func (a *App) SetLocale(locale string) {
	if locale != "de" {
		locale = "en"
	}
	_ = a.updateConfig(func(c *HubConfig) { c.Locale = locale })
}

// SetShowTimestamps toggles the always-visible per-message timestamp column.
// Stored inverted (HideTimestamps) so the historic default stays "visible".
func (a *App) SetShowTimestamps(show bool) {
	_ = a.updateConfig(func(c *HubConfig) { c.HideTimestamps = !show })
}

// SetNotifSound persists the selected mention/live-go notification tone.
// Accepts "none", "bell", or "ping"; anything else falls back to "none".
func (a *App) SetNotifSound(s string) {
	switch s {
	case "bell", "ping", "none":
	default:
		s = "none"
	}
	_ = a.updateConfig(func(c *HubConfig) { c.NotifSound = s })
}

// === Auth flow (Device Code) ===

// StartLogin requests a device code and returns the verification URL + code.
func (a *App) StartLogin() map[string]interface{} {
	clientID := a.auth().ClientID
	if clientID == "" {
		return map[string]interface{}{"error": "no client_id configured"}
	}
	device, err := twitch.RequestDeviceCode(clientID)
	if err != nil {
		return map[string]interface{}{"error": err.Error()}
	}

	// Poll in background
	go func() {
		token, err := twitch.PollForToken(clientID, device.DeviceCode, device.Interval)
		if err != nil {
			runtime.EventsEmit(a.ctx, "loginResult", map[string]interface{}{"error": err.Error()})
			return
		}
		info, err := twitch.ValidateToken(token.AccessToken)
		if err != nil {
			runtime.EventsEmit(a.ctx, "loginResult", map[string]interface{}{"error": err.Error()})
			return
		}
		_ = a.updateConfig(func(c *HubConfig) {
			c.AccessToken, c.RefreshToken = token.AccessToken, token.RefreshToken
			c.Username, c.UserID = info.Login, info.UserID
		})
		// Tokens are memory-only on HubConfig (json:"-"); this puts them
		// into the OS keyring (or the logged plaintext fallback).
		a.saveTwitchTokens()
		// The login decides which Twitch channel is the user's own.
		a.syncOwnChannels()

		// Start the authenticated sender so the user can post immediately.
		go a.connectSendClient()

		// (loadGlobalBadges + liveStatusLoop + tokenRefreshLoop already
		// started during startup() — they're cfg-driven and will start
		// doing real work as soon as we save the fresh token. Don't
		// double-spawn them; that'd just leak goroutines and double the
		// Helix poll load.)
		go a.loadGlobalBadges()

		// Kick an immediate live-check for every configured channel so the
		// green dot appears without waiting up to 60s for the next tick.
		a.mu.Lock()
		chans := a.watchedChannelsLocked()
		a.mu.Unlock()
		for _, raw := range chans {
			// Twitch only: YouTube tabs ("yt:@handle") have their own live
			// detector. Passing them here marked live YouTube tabs offline
			// and fired ~30 failing Helix lookups per YouTube channel.
			ref := parseChannelRef(raw)
			if ref.Platform != "twitch" {
				continue
			}
			go a.loadChannelEmotes(ref.Name)
			go a.checkAndEmitLive(ref.Name)
		}

		// Re-emit "ready" so the frontend (which subscribed during startup)
		// can refresh anything that depended on the username being known.
		runtime.EventsEmit(a.ctx, "ready", a.GetInitialState())

		runtime.EventsEmit(a.ctx, "loginResult", map[string]interface{}{
			"success":  true,
			"username": info.Login,
		})
	}()

	return map[string]interface{}{
		"verificationUri": device.VerificationURI,
		"userCode":        device.UserCode,
	}
}

// OpenURL opens a URL in the user's default browser.
//
// Only http(s) URLs are opened. The webview renders untrusted chat
// content, and on Windows the shell would otherwise also launch file:,
// ms-settings: or any registered protocol handler.
func (a *App) OpenURL(rawURL string) {
	if !platform.IsWebURL(rawURL) {
		log.Printf("[OPEN] refused non-http(s) URL %q", rawURL)
		return
	}
	runtime.BrowserOpenURL(a.ctx, rawURL)
}

// ytLiveInfo is the live stream detected for a YouTube tab.
type ytLiveInfo struct {
	VideoID string
	Title   string
	Since   time.Time // when we detected it (YouTube's start time isn't scraped)
}

// Tab preview thumbnail size (16:9, matches the popover width).
const (
	previewThumbW = 440
	previewThumbH = 248
)

// channelURL returns the public web URL for a tab: the Twitch channel, the
// running YouTube stream if one is live, else the YouTube channel page.
func (a *App) channelURL(channel string) string {
	ref := parseChannelRef(channel)
	if ref.Platform != "youtube" {
		return "https://www.twitch.tv/" + url.PathEscape(ref.Name)
	}
	a.mu.Lock()
	live, ok := a.ytLive[ref.String()]
	a.mu.Unlock()
	if ok && live.VideoID != "" {
		return "https://www.youtube.com/watch?v=" + url.QueryEscape(live.VideoID)
	}
	if strings.HasPrefix(ref.Name, "UC") {
		return "https://www.youtube.com/channel/" + url.PathEscape(ref.Name)
	}
	return "https://www.youtube.com/" + url.PathEscape(ref.Name)
}

// GetTabPreview returns what the tab hover card shows: live state, title,
// game, viewers, start time, a stream thumbnail and the channel URL.
// Twitch data comes from Helix Get Streams (its thumbnail_url template is
// filled in and gets a per-minute cache-buster so the frame stays fresh);
// YouTube from the live detector plus YouTube's live thumbnail.
func (a *App) GetTabPreview(channel string) map[string]interface{} {
	ref := parseChannelRef(channel)
	out := map[string]interface{}{
		"platform": ref.Platform,
		"live":     false,
		"url":      a.channelURL(channel),
	}
	cacheBust := strconv.FormatInt(time.Now().Unix()/60, 10)
	if ref.Platform == "youtube" {
		a.mu.Lock()
		live, ok := a.ytLive[ref.String()]
		a.mu.Unlock()
		if ok && live.VideoID != "" {
			out["live"] = true
			out["title"] = live.Title
			out["startedAt"] = live.Since.UTC().Format(time.RFC3339)
			out["thumbnailUrl"] = "https://i.ytimg.com/vi/" + url.PathEscape(live.VideoID) + "/mqdefault_live.jpg?t=" + cacheBust
		}
		return out
	}
	info := a.fetchStreamInfo(ref.Name)
	if info == nil {
		out["error"] = "could not load stream info"
		return out
	}
	for k, v := range info {
		out[k] = v
	}
	if thumb, _ := info["thumbnailUrl"].(string); thumb != "" {
		thumb = strings.NewReplacer("{width}", strconv.Itoa(previewThumbW), "{height}", strconv.Itoa(previewThumbH)).Replace(thumb)
		out["thumbnailUrl"] = thumb + "?t=" + cacheBust
	}
	return out
}

// OpenChannelInBrowser opens the tab's stream / channel in the system's
// default browser. The URL is built here from the channel key, so the
// frontend never passes a URL.
func (a *App) OpenChannelInBrowser(channel string) {
	if channel == "" {
		return
	}
	u := a.channelURL(channel)
	log.Printf("[OPEN] %s -> %s", channel, u)
	runtime.BrowserOpenURL(a.ctx, u)
}

// GetInitialState returns the initial app state for the frontend to render.
// Called by the frontend AFTER it subscribes to events to avoid race conditions.
func (a *App) GetInitialState() map[string]interface{} {
	a.mu.Lock()
	liveMap := make(map[string]bool, len(a.liveStatus))
	for k, v := range a.liveStatus {
		liveMap[k] = v
	}
	defer a.mu.Unlock()
	au := a.authLocked()
	state := map[string]interface{}{
		"channels":          append([]string(nil), a.cfg.Channels...),
		"highlights":        append([]string(nil), a.cfg.Highlights...),
		"theme":             a.cfg.Theme,
		"onlyShowLive":      a.cfg.OnlyShowLive,
		"userList":          a.cfg.UserList,
		"liveNotifications": !a.cfg.MuteLiveNotifications,
		"loggedIn":          au.AccessToken != "",
		"username":          au.Username,
		"configPath":        hubConfigPath(),
		"liveStatus":        liveMap,
		"locale":            a.cfg.Locale,
		"notifSound":        a.cfg.NotifSound,
		"showTimestamps":    !a.cfg.HideTimestamps,
		"fontSize":          clampFontSize(a.cfg.FontSize),
		"splitLeft":         a.cfg.SplitLeft,
		"splitRight":        a.cfg.SplitRight,
		"splitRatio":        clampSplitRatio(a.cfg.SplitRatio),
	}
	roles := make(map[string]twitch.ChannelRole, len(a.channelRoles))
	for ch, r := range a.channelRoles {
		roles[ch] = r
	}
	state["channelRoles"] = roles
	for k, v := range a.ownChannelStateLocked() {
		state[k] = v // "channels" is the same list as above
	}
	return state
}

// GetConfigPath returns the file path where config is stored.
func (a *App) GetConfigPath() string {
	return hubConfigPath()
}

// GetLogPath returns the log file path.
func (a *App) GetLogPath() string {
	return a.logPath
}

// exeDir returns the directory of the running executable ("" if unknown).
func exeDir() string {
	if exe, err := os.Executable(); err == nil {
		return filepath.Dir(exe)
	}
	return ""
}

// TestSave forces a config save and returns the error string if any.
func (a *App) TestSave() string {
	if err := a.updateConfig(func(*HubConfig) {}); err != nil {
		return err.Error()
	}
	return ""
}

// === Self-update ===

// CheckUpdate queries GitHub releases for the latest published version and
// reports whether it's newer than the running binary. The frontend uses this
// to surface an "update available" button.
func (a *App) CheckUpdate() map[string]interface{} {
	out := map[string]interface{}{
		"current":   version.Version,
		"available": false,
	}
	channel := a.cfg.UpdateChannel
	if channel == "" {
		channel = "stable"
	}
	rel, err := selfupdate.LatestForChannel(version.RepoOwner, version.RepoName, channel)
	if err != nil {
		out["error"] = err.Error()
		return out
	}
	out["latest"] = rel.TagName
	out["notes"] = rel.Body
	out["releaseUrl"] = rel.HTMLURL
	out["channel"] = channel
	out["available"] = selfupdate.IsNewer(version.Version, rel.TagName)
	out["downloadUrl"] = selfupdate.FindAsset(rel, "chathub.exe")
	return out
}

// LookupSevenTV triggers a 7TV cosmetic fetch for a Twitch user id.
// Called by the frontend when the user-card modal opens, so paints/
// badges show up even for users we haven't yet seen chat from. The
// backend dedupes per user — a no-op for users we've already looked
// up — and emits the result via the "sevenTVCosmetic" Wails event
// the frontend already subscribes to.
func (a *App) LookupSevenTV(twitchUserID string) {
	if a.stv != nil && twitchUserID != "" {
		a.stv.LookupUser(twitchUserID)
	}
}

// GetFontSize returns the saved chat font size (px), defaulting to 14.
func (a *App) GetFontSize() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return clampFontSize(a.cfg.FontSize)
}

// clampFontSize maps an unset or out-of-range font size to the default.
func clampFontSize(px int) int {
	if px < 10 || px > 28 {
		return 14
	}
	return px
}

// SetFontSize persists the chat font size. Clamped to [10, 28].
func (a *App) SetFontSize(px int) string {
	if px < 10 {
		px = 10
	}
	if px > 28 {
		px = 28
	}
	if err := a.updateConfig(func(c *HubConfig) { c.FontSize = px }); err != nil {
		return err.Error()
	}
	return ""
}

// GetUpdateChannel returns the saved channel for the settings UI.
func (a *App) GetUpdateChannel() string {
	if a.cfg.UpdateChannel == "" {
		return "stable"
	}
	return a.cfg.UpdateChannel
}

// SetUpdateChannel persists the chosen update channel. Accepts "stable",
// "beta", or "alpha" — other values are coerced to "stable" so a typo
// can't silently disable updates.
func (a *App) SetUpdateChannel(channel string) string {
	c := strings.ToLower(strings.TrimSpace(channel))
	if c != "stable" && c != "beta" && c != "alpha" {
		c = "stable"
	}
	if err := a.updateConfig(func(cfg *HubConfig) { cfg.UpdateChannel = c }); err != nil {
		return err.Error()
	}
	return ""
}

// ApplyUpdate downloads the new exe, swaps it in-place, and relaunches.
// On non-Windows platforms returns a hint so the UI can fall back to
// opening the release page in a browser.
//
// It deliberately takes no URL: the webview renders untrusted chat content,
// so a URL parameter would let injected script install arbitrary code.
// selfupdate.Update re-resolves the release and verifies its SHA-256.
func (a *App) ApplyUpdate() string {
	channel := a.cfg.UpdateChannel
	if channel == "" {
		channel = "stable"
	}
	if err := selfupdate.Update(version.RepoOwner, version.RepoName, channel, version.Version, "chathub.exe"); err != nil {
		log.Printf("[UPDATE] apply failed: %v", err)
		return err.Error()
	}
	log.Printf("[UPDATE] applied, relaunching")
	if err := selfupdate.Restart(); err != nil {
		return err.Error()
	}
	return ""
}

// GetVersion is a tiny helper for the settings UI.
func (a *App) GetVersion() string { return version.Version }

// Logout clears auth.
func (a *App) Logout() {
	_ = a.updateConfig(func(c *HubConfig) {
		c.AccessToken, c.RefreshToken, c.Username, c.UserID = "", "", "", ""
	})
	a.clearTwitchTokens()
	a.mu.Lock()
	if a.send != nil {
		a.send.Disconnect()
		a.send = nil
	}
	a.mu.Unlock()
	a.mu.Lock()
	a.channelRoles = make(map[string]twitch.ChannelRole) // roles belong to the login
	a.mu.Unlock()
	a.syncOwnChannels() // no login, no own Twitch channel
	a.stats.Reset()
}

// SendMessage sends a chat message to a specific channel via Twitch's
// Helix POST /chat/messages endpoint. Replaces the previous IRC PRIVMSG
// path which was silently throttled by Twitch for unverified clients
// after idle — Helix returns an explicit HTTP status + drop_reason so
// the user actually sees why a message was rejected (sub-only, banned,
// duplicate, ratelimit, …). IRC connection is retained for READING
// chat only.
func (a *App) SendMessage(channel, text string) string {
	return a.SendReply(channel, text, "")
}

// SendReply sends text to a Twitch channel as a reply to replyParentID
// (empty = normal message).
func (a *App) SendReply(channel, text, replyParentID string) string {
	au := a.auth()
	if au.AccessToken == "" || au.ClientID == "" {
		log.Printf("[SEND] rejected — no access token / client id")
		return "not logged in"
	}
	if au.UserID == "" {
		log.Printf("[SEND] rejected — no user id (re-login required?)")
		return "missing user id — please re-login"
	}
	channel = strings.ToLower(strings.TrimPrefix(channel, "#"))
	// Slash command (/ban, /timeout, /slow, ...)? It goes through Helix
	// and the answer shows as a system line in that chat.
	// "/me" is a chat message, not a command: it is sent as typed.
	if _, isMe := strings.CutPrefix(strings.ToLower(text), "/me "); strings.HasPrefix(text, "/") && !isMe {
		if status, handled := twitch.HandleSlashCommand(a.helixFor(channel), text); handled {
			a.emitSystem(channel, status)
			return ""
		}
	}
	broadcasterID := a.resolveChannelID(channel)
	if broadcasterID == "" {
		log.Printf("[SEND] could not resolve broadcaster id for #%s", channel)
		return "could not resolve channel"
	}
	log.Printf("[SEND] Helix POST #%s (broadcaster=%s) text=%q", channel, broadcasterID, text)
	if err := twitch.SendChatMessage(au.ClientID, au.AccessToken, broadcasterID, au.UserID, text, replyParentID); err != nil {
		return err.Error()
	}
	return ""
}

// === YouTube auth + send ===

// StartYouTubeLogin spawns an isolated Edge/Chrome window pointed at
// Google's login page. The user authenticates and the resulting session
// cookies get pulled via CDP and saved into the OS keyring. Blocks until
// the user finishes or `timeout` elapses; the frontend should disable the
// button while this is in flight.
func (a *App) StartYouTubeLogin() string {
	// 5 minutes is plenty for typing a password + 2FA. The browser window
	// stays open, so the user can take their time.
	ctx, cancel := context.WithTimeout(a.ctx, 5*time.Minute)
	defer cancel()
	creds, err := youtube.LaunchLoginFlow(ctx, 5*time.Minute)
	if err != nil {
		log.Printf("[YT-LOGIN] %v", err)
		return err.Error()
	}
	if err := youtube.SaveLoginCookies(creds); err != nil {
		log.Printf("[YT-LOGIN] save failed: %v", err)
		return err.Error()
	}
	log.Printf("[YT-LOGIN] cookies saved to OS keyring")
	if a.ctx != nil {
		runtime.EventsEmit(a.ctx, "youtubeLoginChanged", map[string]interface{}{
			"loggedIn": true,
		})
	}
	return ""
}

// LogoutYouTube clears the saved cookies.
func (a *App) LogoutYouTube() string {
	if err := youtube.ClearLoginCookies(); err != nil {
		return err.Error()
	}
	if a.ctx != nil {
		runtime.EventsEmit(a.ctx, "youtubeLoginChanged", map[string]interface{}{
			"loggedIn": false,
		})
	}
	return ""
}

// HasYouTubeLogin reports whether a session is currently saved.
func (a *App) HasYouTubeLogin() bool {
	c, err := youtube.LoadLoginCookies()
	return err == nil && c.Valid()
}

// SendYouTubeMessage posts to the live stream attached to the given tab
// key (e.g. "yt:@DEmiwitv"). The active InnerTube client's SendParams
// identifies the chat; if the channel isn't currently live we surface
// that as an error instead of silently dropping the message.
func (a *App) SendYouTubeMessage(tabKey, text string) string {
	a.mu.Lock()
	client := a.ytClients[tabKey]
	a.mu.Unlock()
	if client == nil {
		return "channel not live (no active YouTube chat session)"
	}
	params := client.SendParams()
	if params == "" {
		return "this channel's chat doesn't accept input (sub-only, follower-only, or chat disabled)"
	}
	creds, err := youtube.LoadLoginCookies()
	if err != nil {
		return "not logged in to YouTube — click Connect YouTube in settings"
	}
	if err := youtube.SendLiveChatMessage(creds, params, text); err != nil {
		log.Printf("[YT-SEND] %v", err)
		return err.Error()
	}
	return ""
}

// GetEmotePicker returns the emotes for the picker in `channel`'s tab:
// the channel's Twitch emotes, its 7TV/BTTV/FFZ sets, third-party globals
// and Twitch globals. YouTube tabs get none (YouTube can't show them).
func (a *App) GetEmotePicker(channel string) []twitch.PickerSection {
	ref := parseChannelRef(channel)
	if ref.Platform != "twitch" {
		return nil
	}
	broadcasterID := a.resolveChannelID(ref.Name)
	au := a.auth()
	clientID, token := au.ClientID, au.AccessToken
	return twitch.BuildEmotePicker(a.twitchEmotes, a.emotes, clientID, token, broadcasterID)
}

// GetUserCard returns Chatterino-style "usercard" data for a user in the
// context of a specific channel. All fields are best-effort — missing data
// (e.g. broadcaster's follower count when not visible to us) is returned as
// empty strings/zeros so the frontend can render what it has.
//
// userIDOrLogin can be a Twitch user ID (preferred, all numeric) or a login;
// if it's a login we resolve it via /helix/users?login=...
func (a *App) GetUserCard(channel, userIDOrLogin string) map[string]interface{} {
	out := map[string]interface{}{}
	au := a.auth()
	if au.AccessToken == "" || au.ClientID == "" {
		out["error"] = "not logged in"
		return out
	}
	channelID := a.resolveChannelID(strings.ToLower(strings.TrimPrefix(channel, "#")))

	// Resolve userID. If the caller passed a numeric string we trust it; else
	// look it up by login.
	userID := userIDOrLogin
	if userID == "" {
		out["error"] = "missing user"
		return out
	}
	isNumeric := true
	for _, r := range userID {
		if r < '0' || r > '9' {
			isNumeric = false
			break
		}
	}
	var login, displayName, avatar, createdAt, description string
	if !isNumeric {
		// Lookup by login
		v, _ := a.helixGetUserBy("login", userID)
		if v != nil {
			userID = v["id"]
			login = v["login"]
			displayName = v["display_name"]
			avatar = v["profile_image_url"]
			createdAt = v["created_at"]
			description = v["description"]
		}
	} else {
		v, _ := a.helixGetUserBy("id", userID)
		if v != nil {
			login = v["login"]
			displayName = v["display_name"]
			avatar = v["profile_image_url"]
			createdAt = v["created_at"]
			description = v["description"]
		}
	}
	out["userId"] = userID
	out["login"] = login
	out["displayName"] = displayName
	out["avatar"] = avatar
	out["createdAt"] = createdAt
	out["description"] = description

	// Account followers count (the user's own followers — only requires
	// "moderator:read:followers" of THAT user, which we don't have. So this
	// usually returns 0/empty for arbitrary users; we still try.)
	if total, ok := a.helixGetFollowerCount(userID); ok {
		out["followers"] = total
	}

	// Following relationship: is `userID` following `channelID`, and since when.
	if channelID != "" && userID != "" {
		if since, ok := a.helixGetFollowSince(channelID, userID); ok {
			out["followingSince"] = since
		} else if h := a.helixFor(channel); h != nil {
			// Twitch only tells the broadcaster and moderators of a
			// channel when someone else followed it.
			if info, err := h.GetUserInfo(userID); err == nil && info.IsFollower {
				out["followingSince"] = info.FollowedAt
			}
		}
	}

	// Subscription status of `userID` to `channelID`. The /subscriptions/user
	// endpoint requires the broadcaster's own token; for other channels Twitch
	// will return 401. We try anyway — if it fails we just skip.
	if channelID != "" && userID != "" {
		if tier, months, ok := a.helixGetSubscription(channelID, userID); ok {
			out["subscribed"] = true
			out["subTier"] = tier
			out["subMonths"] = months
		}
	}

	return out
}

// --- Helix helpers used by GetUserCard ---

func (a *App) helixGet(url string) (map[string]interface{}, int) {
	req, err := http.NewRequest("GET", url, nil)
	if err != nil {
		return nil, 0
	}
	au := a.auth()
	req.Header.Set("Client-Id", au.ClientID)
	req.Header.Set("Authorization", "Bearer "+au.AccessToken)
	resp, err := helixHTTPClient.Do(req)
	if err != nil {
		return nil, 0
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, resp.StatusCode
	}
	var data map[string]interface{}
	if err := json.NewDecoder(resp.Body).Decode(&data); err != nil {
		return nil, resp.StatusCode
	}
	return data, resp.StatusCode
}

func (a *App) helixGetUserBy(field, value string) (map[string]string, bool) {
	data, status := a.helixGet(fmt.Sprintf("https://api.twitch.tv/helix/users?%s=%s", field, value))
	if status != 200 || data == nil {
		return nil, false
	}
	arr, _ := data["data"].([]interface{})
	if len(arr) == 0 {
		return nil, false
	}
	u, _ := arr[0].(map[string]interface{})
	out := make(map[string]string, len(u))
	for k, v := range u {
		s, _ := v.(string)
		out[k] = s
	}
	return out, true
}

func (a *App) helixGetFollowerCount(broadcasterID string) (int, bool) {
	data, status := a.helixGet(fmt.Sprintf("https://api.twitch.tv/helix/channels/followers?broadcaster_id=%s", broadcasterID))
	if status != 200 || data == nil {
		return 0, false
	}
	if total, ok := data["total"].(float64); ok {
		return int(total), true
	}
	return 0, false
}

func (a *App) helixGetFollowSince(broadcasterID, userID string) (string, bool) {
	// /channels/followed lists who `user_id` follows; filter by broadcaster_id.
	data, status := a.helixGet(fmt.Sprintf("https://api.twitch.tv/helix/channels/followed?user_id=%s&broadcaster_id=%s", userID, broadcasterID))
	if status != 200 || data == nil {
		return "", false
	}
	arr, _ := data["data"].([]interface{})
	if len(arr) == 0 {
		return "", false
	}
	row, _ := arr[0].(map[string]interface{})
	since, _ := row["followed_at"].(string)
	return since, since != ""
}

func (a *App) helixGetSubscription(broadcasterID, userID string) (string, int, bool) {
	data, status := a.helixGet(fmt.Sprintf("https://api.twitch.tv/helix/subscriptions/user?broadcaster_id=%s&user_id=%s", broadcasterID, userID))
	if status != 200 || data == nil {
		return "", 0, false
	}
	arr, _ := data["data"].([]interface{})
	if len(arr) == 0 {
		return "", 0, false
	}
	row, _ := arr[0].(map[string]interface{})
	tier, _ := row["tier"].(string)
	// Twitch doesn't expose months via this endpoint; the frontend can compute
	// from badges (subscriber/N) if needed.
	return tier, 0, true
}

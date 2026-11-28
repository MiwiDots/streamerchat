package main

import (
	"strings"
	"time"

	"github.com/miwi/streamerchat/internal/chat"
	"github.com/miwi/streamerchat/internal/config"
	"github.com/miwi/streamerchat/internal/twitch"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

// Mod tools: moderation through Helix in any Twitch channel where the
// logged-in user is the broadcaster or a moderator. Twitch decides: in
// every other channel the calls come back with an error that is shown.

// helixEntry is a cached Helix client and the login it was built for.
type helixEntry struct {
	client *twitch.HelixClient
	userID string
	token  string
}

// helixFor returns a Helix client that acts in channel as the logged-in
// user, or nil when not logged in or the channel cannot be resolved.
// Clients are cached per channel; a refreshed token is pushed into the
// cached client and a different login gets a new one.
func (a *App) helixFor(channel string) *twitch.HelixClient {
	channel = strings.ToLower(strings.TrimPrefix(channel, "#"))
	au := a.auth()
	if channel == "" || au.AccessToken == "" || au.ClientID == "" || au.UserID == "" {
		return nil
	}
	a.mu.Lock()
	e, ok := a.helixClients[channel]
	if ok && e.userID == au.UserID {
		if e.token != au.AccessToken {
			e.client.SetAccessToken(au.AccessToken)
			e.token = au.AccessToken
			a.helixClients[channel] = e
		}
		a.mu.Unlock()
		return e.client
	}
	a.mu.Unlock()

	broadcasterID := a.resolveChannelID(channel)
	if broadcasterID == "" {
		return nil
	}
	client, err := twitch.NewHelixClient(au.ClientID, au.AccessToken, broadcasterID, au.UserID)
	if err != nil {
		return nil
	}
	a.mu.Lock()
	a.helixClients[channel] = helixEntry{client: client, userID: au.UserID, token: au.AccessToken}
	a.mu.Unlock()
	return client
}

// emitSystem shows a system line in channel's chat.
func (a *App) emitSystem(channel, text string) {
	a.emitMessage(channel, chat.Message{
		Platform:  chat.PlatformTwitch,
		Type:      chat.MessageTypeSystem,
		Channel:   channel,
		Timestamp: time.Now(),
		Text:      text,
	})
}

// ModAction performs a user-card moderation action in channel: "ban",
// "unban", "delete" (needs msgID) or "timeout:<seconds>". Returns "" or
// the error to show.
func (a *App) ModAction(channel, action, userID, msgID string) string {
	h := a.helixFor(channel)
	if h == nil {
		return "not logged in"
	}
	if err := twitch.RunModAction(h, action, userID, msgID, "Banned via ChatHub"); err != nil {
		return err.Error()
	}
	return ""
}

// WarnUser issues a Twitch warning in channel (the user must acknowledge
// it before chatting again). reason is required.
func (a *App) WarnUser(channel, userID, reason string) string {
	h := a.helixFor(channel)
	if h == nil {
		return "not logged in"
	}
	if err := h.WarnUser(userID, reason); err != nil {
		return err.Error()
	}
	return ""
}

// GetTimeoutPresets returns the user-card timeout buttons in seconds.
func (a *App) GetTimeoutPresets() []int {
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.cfg.TimeoutPresets) == 0 {
		return append([]int(nil), config.DefaultTimeoutPresets...)
	}
	return append([]int(nil), a.cfg.TimeoutPresets...)
}

// SetTimeoutPresets parses a list like "30s, 1m, 10m, 1h, 1d" and stores
// it. Empty input restores the defaults. Returns "" or an error message.
func (a *App) SetTimeoutPresets(spec string) string {
	presets, err := twitch.ParseTimeoutPresets(spec, config.MaxTimeoutPresets)
	if err != nil {
		return err.Error()
	}
	if err := a.updateConfig(func(c *HubConfig) { c.TimeoutPresets = presets }); err != nil {
		return err.Error()
	}
	return ""
}

// setChannelRole records what the logged-in user is in channel and tells
// the frontend. Twitch reports it for every channel the authenticated
// connection joins, so mod tools and the role marker work without the
// user having to write there first.
func (a *App) setChannelRole(channel string, role twitch.ChannelRole) {
	channel = strings.ToLower(strings.TrimPrefix(channel, "#"))
	a.mu.Lock()
	prev, had := a.channelRoles[channel]
	a.channelRoles[channel] = role
	a.mu.Unlock()
	if (had && prev == role) || a.ctx == nil {
		return
	}
	runtime.EventsEmit(a.ctx, "channelRole", map[string]interface{}{
		"channel": channel,
		"role":    role,
	})
}

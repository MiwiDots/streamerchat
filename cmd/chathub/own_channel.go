package main

import (
	"strings"

	"github.com/miwi/streamerchat/internal/platform"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

// Own channels: the chats of the user's own stream (the Twitch channel
// they are logged in as, plus a YouTube channel they name in Settings).
// They are watched without being part of HubConfig.Channels, and the
// frontend pins their tabs to the end of the bar and only shows them
// while the stream is live (or always, see OwnChannelAlways).

// How the own channels are presented (HubConfig.OwnChannelMode).
const (
	ownModeTab   = "tab"   // tabs at the end of the bar (default)
	ownModeSplit = "split" // opened in the split view when they show up
	ownModeOff   = "off"   // no own channels at all
)

// normalizeOwnMode maps an unset or unknown mode to the default.
func normalizeOwnMode(mode string) string {
	switch mode {
	case ownModeSplit, ownModeOff:
		return mode
	}
	return ownModeTab
}

// normalizeYouTubeHandle cleans up a handle typed into Settings: a
// channel URL is reduced to its last path element and a bare name gets
// the "@" YouTube handles carry. UC… channel ids are kept as they are.
func normalizeYouTubeHandle(s string) string {
	s = strings.TrimSpace(s)
	s = strings.TrimRight(s, "/")
	if i := strings.LastIndex(s, "/"); i >= 0 {
		s = s[i+1:]
	}
	if s == "" || strings.HasPrefix(s, "@") || strings.HasPrefix(s, "UC") {
		return s
	}
	return "@" + s
}

// ownChannelRefs lists the own channels for the given settings and login.
func ownChannelRefs(mode, twitchLogin string, loggedIn bool, youTube string) []ChannelRef {
	if normalizeOwnMode(mode) == ownModeOff {
		return nil
	}
	var refs []ChannelRef
	if login := strings.ToLower(twitchLogin); loggedIn && platform.IsTwitchLogin(login) {
		refs = append(refs, ChannelRef{Platform: "twitch", Name: login})
	}
	if youTube != "" {
		refs = append(refs, ChannelRef{Platform: "youtube", Name: youTube})
	}
	return refs
}

// ownChannelRefsLocked is ownChannelRefs for the current config. Caller
// holds a.mu.
func (a *App) ownChannelRefsLocked() []ChannelRef {
	au := a.authLocked()
	return ownChannelRefs(a.cfg.OwnChannelMode, au.Username, au.AccessToken != "", a.cfg.OwnYouTube)
}

// ownChannelStateLocked is what the frontend needs to know about the own
// channels. Caller holds a.mu.
func (a *App) ownChannelStateLocked() map[string]interface{} {
	keys := []string{}
	for _, ref := range a.ownChannelRefsLocked() {
		keys = append(keys, ref.String())
	}
	return map[string]interface{}{
		"ownChannels":      keys,
		"ownChannelMode":   normalizeOwnMode(a.cfg.OwnChannelMode),
		"ownChannelAlways": a.cfg.OwnChannelAlways,
		"ownYouTube":       a.cfg.OwnYouTube,
		"ownActivity":      a.cfg.ActivityFeed,
		"ownStats":         a.cfg.ChatStats,
		"channels":         append([]string(nil), a.cfg.Channels...),
	}
}

// watchedChannelsLocked returns every channel that is being watched: the
// user's list plus the own channels, without duplicates. Caller holds a.mu.
func (a *App) watchedChannelsLocked() []string {
	out := append([]string(nil), a.cfg.Channels...)
	seen := make(map[string]bool, len(out))
	for _, c := range out {
		seen[c] = true
	}
	for key := range a.ownActive {
		if !seen[key] {
			out = append(out, key)
		}
	}
	return out
}

// syncOwnChannels starts watching own channels that are new and stops
// those that are no longer own (logout, settings change), then tells the
// frontend. A channel that is also in the user's list keeps being watched
// either way. Call it whenever the login or the own-channel settings change.
func (a *App) syncOwnChannels() {
	a.mu.Lock()
	want := a.ownChannelRefsLocked()
	wanted := make(map[string]bool, len(want))
	for _, ref := range want {
		wanted[ref.String()] = true
	}
	listed := make(map[string]bool, len(a.cfg.Channels))
	for _, c := range a.cfg.Channels {
		listed[c] = true
	}
	var start, stop []ChannelRef
	for key, ref := range a.ownActive {
		if !wanted[key] {
			delete(a.ownActive, key)
			if !listed[key] {
				stop = append(stop, ref)
			}
		}
	}
	for _, ref := range want {
		key := ref.String()
		if _, ok := a.ownActive[key]; !ok {
			a.ownActive[key] = ref
			if !listed[key] {
				start = append(start, ref)
			}
		}
	}
	state := a.ownChannelStateLocked()
	a.mu.Unlock()

	for _, ref := range stop {
		a.stopChannelWatcher(ref)
	}
	for _, ref := range start {
		a.startChannelWatcher(ref)
	}
	a.syncOwnEventSub()
	if a.ctx != nil {
		runtime.EventsEmit(a.ctx, "ownChannels", state)
	}
}

// SetOwnChannel persists the own-channel settings: how the own channels
// are shown (tab / split / off), whether they also show while offline,
// and the user's YouTube handle ("" = none).
func (a *App) SetOwnChannel(mode string, always bool, youTube string) string {
	err := a.updateConfig(func(c *HubConfig) {
		c.OwnChannelMode = normalizeOwnMode(mode)
		c.OwnChannelAlways = always
		c.OwnYouTube = normalizeYouTubeHandle(youTube)
	})
	a.syncOwnChannels()
	if err != nil {
		return err.Error()
	}
	return ""
}

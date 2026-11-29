package main

import (
	"context"
	"log"

	"github.com/miwi/streamerchat/internal/chat"
	"github.com/miwi/streamerchat/internal/config"
	"github.com/miwi/streamerchat/internal/eventsub"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

// Own-channel extras: the activity feed and AutoMod queue (Twitch
// EventSub on the user's own channel) and the chat stats. The activity
// feed and the stats are optional and off by default (HubConfig).

// ownTwitchLocked returns the login of the user's own Twitch channel, or
// "" when there is none (not logged in, own channels off). Caller holds
// a.mu.
func (a *App) ownTwitchLocked() string {
	for _, ref := range a.ownChannelRefsLocked() {
		if ref.Platform == "twitch" {
			return ref.Name
		}
	}
	return ""
}

// isOwnChannelLocked reports whether key (as in HubConfig.Channels) is
// one of the user's own channels. Caller holds a.mu.
func (a *App) isOwnChannelLocked(key string) bool {
	_, ok := a.ownActive[key]
	return ok
}

// syncOwnEventSub starts, restarts or stops the EventSub connection so
// that it runs exactly while the own Twitch channel is on screen for the
// user: live, or always shown. Someone who never streams never opens it.
// Call after the login, the own-channel settings or the own channel's
// live status changed.
func (a *App) syncOwnEventSub() {
	a.mu.Lock()
	au := a.authLocked()
	channel := a.ownTwitchLocked()
	want := channel != "" && au.UserID != "" && au.ClientID != "" &&
		(a.liveStatus[channel] || a.cfg.OwnChannelAlways)
	if want && a.esClient != nil && a.esUser == au.UserID {
		a.mu.Unlock()
		return // already running for this login
	}
	if a.esCancel != nil {
		a.esCancel()
		a.esCancel, a.esClient, a.esUser = nil, nil, ""
	}
	if !want || a.ctx == nil {
		a.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(a.ctx)
	client := eventsub.New(ctx, au.ClientID, au.AccessToken, au.UserID, au.UserID, func(ev eventsub.Event) {
		a.onOwnEvent(channel, ev)
	})
	a.esCancel, a.esClient, a.esUser = cancel, client, au.UserID
	a.mu.Unlock()
	log.Printf("[EVENTSUB] starting for own channel #%s", channel)
	go client.Start()
}

// onOwnEvent forwards one EventSub event of the own channel.
func (a *App) onOwnEvent(channel string, ev eventsub.Event) {
	switch ev.Type {
	case eventsub.EventAutoModHold:
		// AutoMod has its own cards in chat, not the activity feed.
		runtime.EventsEmit(a.ctx, "automodHold", map[string]interface{}{
			"channel":   channel,
			"messageId": ev.Meta["messageId"],
			"user":      ev.User,
			"userId":    ev.UserID,
			"login":     ev.Meta["login"],
			"text":      ev.Message,
			"reason":    ev.Meta["reason"],
			"category":  ev.Meta["category"],
			"level":     ev.Meta["level"],
			"timestamp": ev.Timestamp.UnixMilli(),
		})
		return
	case eventsub.EventAutoModUpdate:
		runtime.EventsEmit(a.ctx, "automodUpdate", map[string]interface{}{
			"messageId": ev.Meta["messageId"],
			"status":    ev.Meta["status"],
			"moderator": ev.Meta["moderator"],
		})
		return
	}
	a.mu.Lock()
	feed := a.cfg.ActivityFeed
	a.mu.Unlock()
	if feed {
		runtime.EventsEmit(a.ctx, "activity", map[string]interface{}{
			"channel":   channel,
			"type":      string(ev.Type),
			"user":      ev.User,
			"userId":    ev.UserID,
			"message":   ev.Message,
			"meta":      ev.Meta,
			"timestamp": ev.Timestamp.UnixMilli(),
		})
	}
	if ev.Type == eventsub.EventReward {
		a.emitMessage(channel, redemptionMessage(ev, channel))
	}
}

// redemptionMessage turns a channel-points redemption into a chat line.
func redemptionMessage(ev eventsub.Event, channel string) chat.Message {
	title, _ := ev.Meta["reward"].(string)
	cost, _ := ev.Meta["cost"].(float64)
	login, _ := ev.Meta["login"].(string)
	rewardID, _ := ev.Meta["rewardId"].(string)
	return chat.Message{
		Platform:    chat.PlatformTwitch,
		Type:        chat.MessageTypeRedemption,
		Channel:     channel,
		Timestamp:   ev.Timestamp,
		UserID:      ev.UserID,
		Username:    login,
		DisplayName: ev.User,
		RewardTitle: title,
		RewardCost:  int(cost),
		RewardID:    rewardID,
	}
}

// AutoModAction approves (allow=true) or denies a message AutoMod held in
// the own channel. Returns "" or a user-facing error (already handled or
// expired: Twitch answers 400 for those).
func (a *App) AutoModAction(msgID string, allow bool) string {
	if msgID == "" {
		return "missing message id"
	}
	a.mu.Lock()
	channel := a.ownTwitchLocked()
	a.mu.Unlock()
	h := a.helixFor(channel)
	if h == nil {
		return "not logged in"
	}
	if err := h.ModerateHeldMessage(msgID, allow); err != nil {
		log.Printf("[AUTOMOD] %v", err)
		return err.Error()
	}
	return ""
}

// SetOwnFeatures turns the activity feed and the chat stats of the own
// channel on or off.
func (a *App) SetOwnFeatures(activityFeed, chatStats bool) string {
	err := a.updateConfig(func(c *HubConfig) {
		c.ActivityFeed, c.ChatStats = activityFeed, chatStats
	})
	if !chatStats {
		a.stats.Reset() // nothing is counted while the stats are off
	}
	a.syncOwnChannels() // tells the frontend
	if err != nil {
		return err.Error()
	}
	return ""
}

// recordStats counts msg for the chat stats if they are on and channel
// is one of the user's own.
func (a *App) recordStats(channel string, msg chat.Message) {
	a.mu.Lock()
	count := a.cfg.ChatStats && a.isOwnChannelLocked(channel)
	a.mu.Unlock()
	if count {
		a.stats.Record(msg)
	}
}

// GetChatStats returns the stats of the own channels: totals since the
// last reset and the chat.StatsTopN most active chatters, without bots.
func (a *App) GetChatStats() chat.StatsSnapshot {
	names := a.GetStatsIgnoredUsers()
	ignored := make(map[string]bool, len(names))
	for _, n := range names {
		ignored[n] = true
	}
	bots := a.botDetector // set once in startup; safe for concurrent use
	return a.stats.Snapshot(chat.StatsTopN, func(p chat.Platform, username string) bool {
		if ignored[chat.NormalizeChatterName(username)] {
			return true
		}
		// The known-bot list only has Twitch logins.
		return p == chat.PlatformTwitch && bots != nil && bots.IsBot(username)
	})
}

// ResetChatStats starts a fresh stats session (e.g. at stream start).
func (a *App) ResetChatStats() {
	a.stats.Reset()
}

// GetStatsIgnoredUsers returns the users hidden from the stats.
func (a *App) GetStatsIgnoredUsers() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.cfg.StatsIgnoredUsers) == 0 {
		return append([]string(nil), config.DefaultStatsIgnoredUsers...)
	}
	return append([]string(nil), a.cfg.StatsIgnoredUsers...)
}

// SetStatsIgnoredUsers stores a comma/space separated list of usernames
// to hide from the stats. Empty input restores the default bot list.
// Returns "" or an error message.
func (a *App) SetStatsIgnoredUsers(spec string) string {
	names, err := chat.ParseIgnoredUsers(spec, config.MaxStatsIgnoredUsers)
	if err != nil {
		return err.Error()
	}
	if err := a.updateConfig(func(c *HubConfig) { c.StatsIgnoredUsers = names }); err != nil {
		return err.Error()
	}
	return ""
}

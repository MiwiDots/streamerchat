package main

import (
	"testing"

	"github.com/miwi/streamerchat/internal/chat"
)

func TestRecordStatsOnlyOwnChannelsAndWhenEnabled(t *testing.T) {
	a := NewApp()
	a.cfg = &HubConfig{ChatStats: true}
	a.ownActive["me"] = ChannelRef{Platform: "twitch", Name: "me"}
	msg := chat.Message{Platform: chat.PlatformTwitch, Type: chat.MessageTypeChat, Username: "viewer"}

	a.recordStats("someoneelse", msg) // not an own channel
	a.recordStats("me", msg)
	if got := a.GetChatStats().Messages; got != 1 {
		t.Fatalf("own channel message must count once, got %d", got)
	}

	a.cfg.ChatStats = false
	a.recordStats("me", msg)
	if got := a.GetChatStats().Messages; got != 1 {
		t.Fatalf("nothing is counted while the stats are off, got %d", got)
	}
}

func TestStatsIgnoreListDefaultsAndBots(t *testing.T) {
	a := NewApp()
	a.cfg = &HubConfig{ChatStats: true}
	a.ownActive["me"] = ChannelRef{Platform: "twitch", Name: "me"}
	for _, name := range []string{"nightbot", "viewer", "viewer"} {
		a.recordStats("me", chat.Message{Platform: chat.PlatformTwitch, Type: chat.MessageTypeChat, Username: name})
	}
	snap := a.GetChatStats()
	if snap.Messages != 2 || snap.IgnoredMessages != 1 || len(snap.Top) != 1 || snap.Top[0].Username != "viewer" {
		t.Fatalf("default bot list must hide nightbot: %+v", snap)
	}
	// Saves the config: TestMain points it at a temp dir.
	if got := a.SetStatsIgnoredUsers("@Viewer, viewer"); got != "" {
		t.Fatalf("SetStatsIgnoredUsers: %s", got)
	}
	if list := a.GetStatsIgnoredUsers(); len(list) != 1 || list[0] != "viewer" {
		t.Fatalf("ignore list not normalized: %v", list)
	}
}

package twitch

import (
	"testing"

	"github.com/miwi/streamerchat/internal/chat"
)

func TestHasChatBotBadge(t *testing.T) {
	if HasChatBotBadge(nil) {
		t.Error("no badges must not count as a bot")
	}
	if HasChatBotBadge([]chat.Badge{{Name: "moderator", Version: "1"}}) {
		t.Error("a moderator badge is not the bot badge")
	}
	if !HasChatBotBadge([]chat.Badge{{Name: "moderator", Version: "1"}, {Name: ChatBotBadge, Version: "1"}}) {
		t.Error("bot badge not detected")
	}
}

func TestBotDetectorLearn(t *testing.T) {
	bd := &BotDetector{knownBots: map[string]bool{}}
	if bd.IsBot("MyBot") {
		t.Fatal("unknown account reported as bot")
	}
	bd.Learn(" MyBot ")
	bd.Learn("")
	if !bd.IsBot("mybot") || !bd.IsBot("MYBOT") {
		t.Error("learned bot not found case-insensitively")
	}
	if got := bd.Count(); got != 1 {
		t.Errorf("Count = %d, want 1", got)
	}
}

package twitch

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/miwi/streamerchat/internal/chat"
)

// ChatBotBadge is the badge set Twitch itself puts on the messages of
// chatbots that send through its API and were authorized for the channel
// ("Chat Bot" badge, in the badges tag as "bot-badge/1").
const ChatBotBadge = "bot-badge"

// HasChatBotBadge reports whether Twitch marked the author as a chatbot.
func HasChatBotBadge(badges []chat.Badge) bool {
	for _, b := range badges {
		if b.Name == ChatBotBadge {
			return true
		}
	}
	return false
}

// BotDetector checks if users are known Twitch bots. Two sources: a
// third-party list of bot logins loaded at startup (it also knows bots
// that only lurk), and Learn for accounts Twitch itself marked as bots.
type BotDetector struct {
	mu        sync.RWMutex
	knownBots map[string]bool // lowercase username -> is bot
}

type botAPIResponse struct {
	Bots [][]interface{} `json:"bots"` // [username, channel_count, last_seen]
}

// NewBotDetector loads the known bot list from TwitchInsights API.
func NewBotDetector() *BotDetector {
	bd := &BotDetector{
		knownBots: make(map[string]bool),
	}

	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Get("https://api.twitchinsights.net/v1/bots/all")
	if err != nil {
		return bd
	}
	defer resp.Body.Close()

	var data botAPIResponse
	if err := json.NewDecoder(resp.Body).Decode(&data); err != nil {
		return bd
	}

	for _, bot := range data.Bots {
		if len(bot) > 0 {
			if name, ok := bot[0].(string); ok {
				bd.knownBots[strings.ToLower(name)] = true
			}
		}
	}

	return bd
}

// IsBot checks if a username is a known bot.
func (bd *BotDetector) IsBot(username string) bool {
	bd.mu.RLock()
	defer bd.mu.RUnlock()
	return bd.knownBots[strings.ToLower(username)]
}

// Learn records username as a bot, e.g. after a message with the Chat
// Bot badge. Safe for concurrent use; an empty name is ignored.
func (bd *BotDetector) Learn(username string) {
	name := strings.ToLower(strings.TrimSpace(username))
	if name == "" {
		return
	}
	bd.mu.Lock()
	bd.knownBots[name] = true
	bd.mu.Unlock()
}

// Count returns the number of known bots in the database.
func (bd *BotDetector) Count() int {
	bd.mu.RLock()
	defer bd.mu.RUnlock()
	return len(bd.knownBots)
}

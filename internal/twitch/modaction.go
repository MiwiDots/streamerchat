package twitch

import (
	"fmt"
	"sort"
	"strconv"
	"strings"
)

// Mod actions the user card can trigger (RunModAction). Timeouts are
// "timeout:<seconds>".
const (
	ModActionBan     = "ban"
	ModActionUnban   = "unban"
	ModActionDelete  = "delete"
	modActionTimeout = "timeout:"
)

// RunModAction performs a user-card moderation action through h: "ban",
// "unban", "delete" (needs msgID) or "timeout:<seconds>". banReason is
// the reason Twitch records for a ban.
func RunModAction(h *HelixClient, action, userID, msgID, banReason string) error {
	if h == nil {
		return fmt.Errorf("not logged in")
	}
	switch action {
	case ModActionBan:
		return h.BanUser(userID, banReason)
	case ModActionUnban:
		return h.UnbanUser(userID)
	case ModActionDelete:
		// No id (card opened from a list, not from a message): nothing
		// to delete — say so instead of reporting a fake success.
		if msgID == "" {
			return fmt.Errorf("no message id — can only delete a message opened from chat")
		}
		return h.DeleteMessage(msgID)
	}
	if secs, ok := strings.CutPrefix(action, modActionTimeout); ok {
		n, err := strconv.Atoi(secs)
		if err != nil {
			return fmt.Errorf("invalid timeout: %s", secs)
		}
		// The range (1s..14d) is validated by TimeoutUser.
		return h.TimeoutUser(userID, n, "Timed out")
	}
	return fmt.Errorf("unknown action: %s", action)
}

// ParseTimeoutPresets validates a comma/space separated duration list
// like "30s, 1m, 10m, 1h, 1d": each 1s..14d, at most max entries,
// duplicates dropped, sorted. Empty input returns nil (= defaults).
func ParseTimeoutPresets(spec string, max int) ([]int, error) {
	fields := strings.FieldsFunc(spec, func(r rune) bool { return r == ',' || r == ' ' || r == ';' })
	if len(fields) == 0 {
		return nil, nil
	}
	seen := map[int]bool{}
	var out []int
	for _, f := range fields {
		n, err := ParseDuration(f)
		if err != nil || n < 1 || n > MaxTimeoutSeconds {
			return nil, fmt.Errorf("invalid timeout %q (use e.g. 30s, 10m, 1h, 1d; max 14d)", f)
		}
		if !seen[n] {
			seen[n] = true
			out = append(out, n)
		}
	}
	if len(out) > max {
		return nil, fmt.Errorf("at most %d timeout buttons", max)
	}
	sort.Ints(out)
	return out, nil
}

package twitch

import (
	"reflect"
	"strings"
	"testing"
)

func TestParseTimeoutPresets(t *testing.T) {
	got, err := ParseTimeoutPresets("1h, 30s 10m;30s", 8)
	if err != nil || !reflect.DeepEqual(got, []int{30, 600, 3600}) {
		t.Fatalf("got %v, %v", got, err)
	}
	if got, err := ParseTimeoutPresets("  ", 8); got != nil || err != nil {
		t.Fatalf("empty input must give nil defaults, got %v, %v", got, err)
	}
	if _, err := ParseTimeoutPresets("15d", 8); err == nil {
		t.Error("15d is above Twitch's maximum")
	}
	if _, err := ParseTimeoutPresets("1s 2s 3s", 2); err == nil {
		t.Error("more entries than max must fail")
	}
}

func TestRunModActionRejectsBadInput(t *testing.T) {
	if err := RunModAction(nil, ModActionBan, "1", "", ""); err == nil {
		t.Error("nil client must fail")
	}
	h, err := NewHelixClient("cid", "tok", "1", "1")
	if err != nil {
		t.Fatal(err)
	}
	for action, want := range map[string]string{
		"delete":      "no message id",
		"timeout:abc": "invalid timeout",
		"explode":     "unknown action",
	} {
		err := RunModAction(h, action, "42", "", "")
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: got %v, want %q", action, err, want)
		}
	}
}

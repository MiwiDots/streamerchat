package main

import (
	"reflect"
	"testing"
)

func TestOwnChannelRefs(t *testing.T) {
	tw := ChannelRef{Platform: "twitch", Name: "miwitv"}
	yt := ChannelRef{Platform: "youtube", Name: "@miwi"}
	cases := []struct {
		name        string
		mode, login string
		loggedIn    bool
		youTube     string
		want        []ChannelRef
	}{
		{"logged in, both", "", "MiwiTV", true, "@miwi", []ChannelRef{tw, yt}},
		{"split mode keeps both", ownModeSplit, "miwitv", true, "@miwi", []ChannelRef{tw, yt}},
		{"off: none", ownModeOff, "miwitv", true, "@miwi", nil},
		{"not logged in: youtube only", "tab", "miwitv", false, "@miwi", []ChannelRef{yt}},
		{"nothing configured", "tab", "", false, "", nil},
		{"invalid login ignored", "tab", "not a login!", true, "", nil},
	}
	for _, c := range cases {
		got := ownChannelRefs(c.mode, c.login, c.loggedIn, c.youTube)
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}

func TestNormalizeOwnMode(t *testing.T) {
	for in, want := range map[string]string{"": ownModeTab, "bogus": ownModeTab, "tab": ownModeTab, "split": ownModeSplit, "off": ownModeOff} {
		if got := normalizeOwnMode(in); got != want {
			t.Errorf("normalizeOwnMode(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestNormalizeYouTubeHandle(t *testing.T) {
	for in, want := range map[string]string{
		"":                                  "",
		"  @DEmiwitv ":                      "@DEmiwitv",
		"DEmiwitv":                          "@DEmiwitv",
		"https://www.youtube.com/@DEmiwitv": "@DEmiwitv",
		"https://youtube.com/@DEmiwitv/":    "@DEmiwitv",
		"UCabcdefghijklmnopqrstuv":          "UCabcdefghijklmnopqrstuv",
		"youtube.com/channel/UCabcdef":      "UCabcdef",
	} {
		if got := normalizeYouTubeHandle(in); got != want {
			t.Errorf("normalizeYouTubeHandle(%q) = %q, want %q", in, got, want)
		}
	}
}

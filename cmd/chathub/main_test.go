package main

import (
	"fmt"
	"os"
	"testing"
)

// TestMain points the config location at a temp dir for the whole test
// binary. Anything that saves the config (updateConfig) would otherwise
// overwrite the developer's real ChatHub config.
func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "chathub-test-")
	if err != nil {
		fmt.Fprintln(os.Stderr, "temp dir:", err)
		os.Exit(1)
	}
	// hubConfigPath prefers APPDATA and falls back to the home directory.
	os.Setenv("APPDATA", dir)
	os.Setenv("HOME", dir)
	os.Setenv("USERPROFILE", dir)
	code := m.Run()
	os.RemoveAll(dir)
	os.Exit(code)
}

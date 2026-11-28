package main

import (
	"fmt"
	"log"

	"github.com/miwi/streamerchat/internal/selfupdate"
	"github.com/miwi/streamerchat/internal/version"
)

// StreamerChat is being retired: ChatHub has taken over its features (own
// channel tabs, mod tools, AutoMod, activity feed, stats). The frontend
// shows a notice at every start that points to ChatHub.

// chatHubAsset is ChatHub's file name in a GitHub release.
const chatHubAsset = "chathub.exe"

// ChatHubDownloadURL returns where to get ChatHub: the chathub.exe of the
// newest release on the user's update channel, so a beta user is sent to
// the beta. If that cannot be determined it is the releases page.
func (a *App) ChatHubDownloadURL() string {
	fallback := fmt.Sprintf("https://github.com/%s/%s/releases", version.RepoOwner, version.RepoName)
	rel, err := selfupdate.LatestForChannel(version.RepoOwner, version.RepoName, a.GetUpdateChannel())
	if err != nil {
		log.Printf("[SUNSET] release lookup failed: %v", err)
		return fallback
	}
	if url := selfupdate.FindAsset(rel, chatHubAsset); url != "" {
		return url
	}
	return fallback
}

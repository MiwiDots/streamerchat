package twitch

import "strings"

// ChannelRole is what the logged-in user is in one channel's chat.
type ChannelRole struct {
	Broadcaster bool `json:"broadcaster"`
	Moderator   bool `json:"moderator"`
	VIP         bool `json:"vip"`
}

// CanModerate reports whether the role may use the moderation tools.
func (r ChannelRole) CanModerate() bool { return r.Broadcaster || r.Moderator }

// roleFromTags reads the role out of the tags of a USERSTATE (or any
// message of the user): the badges list names broadcaster / moderator /
// vip, and "mod=1" marks moderators as well.
func roleFromTags(tags map[string]string) ChannelRole {
	var r ChannelRole
	for _, b := range strings.Split(tags["badges"], ",") {
		name, _, _ := strings.Cut(b, "/")
		switch name {
		case "broadcaster":
			r.Broadcaster = true
		case "moderator":
			r.Moderator = true
		case "vip":
			r.VIP = true
		}
	}
	if tags["mod"] == "1" {
		r.Moderator = true
	}
	return r
}

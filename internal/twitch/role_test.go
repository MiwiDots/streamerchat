package twitch

import "testing"

func TestRoleFromTags(t *testing.T) {
	cases := []struct {
		name string
		tags map[string]string
		want ChannelRole
	}{
		{"viewer", map[string]string{"badges": "subscriber/12,premium/1", "mod": "0"}, ChannelRole{}},
		{"no tags", nil, ChannelRole{}},
		{"moderator badge", map[string]string{"badges": "moderator/1,subscriber/6"}, ChannelRole{Moderator: true}},
		{"mod flag only", map[string]string{"badges": "", "mod": "1"}, ChannelRole{Moderator: true}},
		{"vip", map[string]string{"badges": "vip/1"}, ChannelRole{VIP: true}},
		{"broadcaster", map[string]string{"badges": "broadcaster/1,subscriber/3000"}, ChannelRole{Broadcaster: true}},
	}
	for _, c := range cases {
		if got := roleFromTags(c.tags); got != c.want {
			t.Errorf("%s: got %+v, want %+v", c.name, got, c.want)
		}
	}
	if (ChannelRole{VIP: true}).CanModerate() || !(ChannelRole{Moderator: true}).CanModerate() || !(ChannelRole{Broadcaster: true}).CanModerate() {
		t.Error("CanModerate wrong")
	}
}

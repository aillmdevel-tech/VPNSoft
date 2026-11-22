package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestPlayStagesOnlyEncryptedOutbounds(t *testing.T) {
	dir := t.TempDir()
	cases := []struct {
		id, config string
		want       bool
	}{
		{"plaintext", `{"outbounds":[{"protocol":"socks","settings":{}}]}`, false},
		{"insecure", `{"outbounds":[{"protocol":"vless","settings":{},"streamSettings":{"security":"tls","tlsSettings":{"allowInsecure":true}}}]}`, false},
		{"fallback", `{"outbounds":[{"protocol":"vless","settings":{},"streamSettings":{"security":"tls"}},{"protocol":"freedom"}]}`, false},
		{"reality", `{"outbounds":[{"protocol":"vless","settings":{},"streamSettings":{"security":"reality"}}],"routing":{"rules":[{"outboundTag":"direct"}]},"inbounds":[{"listen":"0.0.0.0"}]}`, true},
	}
	for _, tc := range cases {
		t.Run(tc.id, func(t *testing.T) {
			if err := os.WriteFile(filepath.Join(dir, tc.id+".json"), []byte(tc.config), 0600); err != nil {
				t.Fatal(err)
			}
			_, data, got := safePlayProfile(dir, profile{ID: tc.id, Kind: "vless", Port: 21000})
			if got != tc.want {
				t.Fatalf("allowed = %t", got)
			}
			if got && (bytes.Contains(data, []byte("0.0.0.0")) || bytes.Contains(data, []byte("routing"))) {
				t.Fatal("copied untrusted routing or listener")
			}
		})
	}
}

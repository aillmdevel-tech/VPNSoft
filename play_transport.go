package main

import (
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

// Set at link time for the Google Play build.
var distributionChannel string

func safePlayProfile(dir string, p profile) (string, []byte, bool) {
	if !profileID.MatchString(p.ID) {
		return "", nil, false
	}
	ext := ".json"
	switch p.Kind {
	case "external":
		return "", nil, false
	case "amneziawg":
		ext = ".conf"
	case "trusttunnel":
		ext = ".toml"
	}
	body, err := os.ReadFile(filepath.Join(dir, p.ID+ext))
	if err != nil {
		return "", nil, false
	}
	switch p.Kind {
	case "amneziawg", "mieru":
		// These engines use authenticated encryption for every peer connection.
		return ext, body, true
	case "trusttunnel":
		// The TrustTunnel engine uses HTTPS. Reject profiles which request
		// disabled certificate verification.
		return ext, body, strings.Count(string(body), "skip_verification") == 1 &&
			strings.Contains(string(body), "\nskip_verification = false\n")
	case "naive":
		var input struct{ Proxy string }
		if json.Unmarshal(body, &input) != nil {
			return "", nil, false
		}
		proxy, err := url.Parse(input.Proxy)
		if err != nil || proxy.Hostname() == "" || (proxy.Scheme != "https" && proxy.Scheme != "quic") {
			return "", nil, false
		}
		clean, _ := json.Marshal(map[string]string{"listen": "socks://" + p.endpoint(), "proxy": proxy.String()})
		return ext, clean, true
	}

	// Allow only a single encrypted Xray outbound. Rebuild its local listener
	// so imported routing rules, DNS and additional inbounds cannot bypass it.
	var input struct{ Outbounds []map[string]json.RawMessage }
	if json.Unmarshal(body, &input) != nil || len(input.Outbounds) != 1 {
		return "", nil, false
	}
	out := input.Outbounds[0]
	var protocol string
	var transport struct {
		Security string
		TLS      struct{ AllowInsecure bool } `json:"tlsSettings"`
	}
	if json.Unmarshal(out["protocol"], &protocol) != nil {
		return "", nil, false
	}
	if protocol != "wireguard" {
		if json.Unmarshal(out["streamSettings"], &transport) != nil || transport.TLS.AllowInsecure ||
			(transport.Security != "tls" && transport.Security != "reality") {
			return "", nil, false
		}
		switch protocol {
		case "vless", "vmess", "trojan", "shadowsocks", "socks", "http", "hysteria":
		default:
			return "", nil, false
		}
	}
	encrypted := map[string]json.RawMessage{"protocol": out["protocol"], "settings": out["settings"]}
	if stream := out["streamSettings"]; len(stream) > 0 {
		encrypted["streamSettings"] = stream
	}
	clean, err := json.Marshal(map[string]any{
		"inbounds":  []map[string]any{{"listen": "127.0.0.1", "port": p.Port, "protocol": "socks"}},
		"outbounds": []map[string]json.RawMessage{encrypted},
	})
	return ext, clean, err == nil
}

func stagePlayProfiles(dir string, profiles []profile) (string, []profile, error) {
	stage, err := os.MkdirTemp(filepath.Dir(dir), "encrypted-engines-")
	if err != nil {
		return "", nil, err
	}
	var allowed []profile
	for _, p := range profiles {
		ext, body, ok := safePlayProfile(dir, p)
		if !ok {
			continue
		}
		err = os.WriteFile(filepath.Join(stage, p.ID+ext), body, 0600)
		if err != nil {
			break
		}
		if p.Kind == "naive" {
			cert, readErr := os.ReadFile(filepath.Join(dir, p.ID+".pem"))
			if readErr == nil {
				err = os.WriteFile(filepath.Join(stage, p.ID+".pem"), cert, 0600)
				if err != nil {
					break
				}
			} else if !os.IsNotExist(readErr) {
				err = readErr
				break
			}
		}
		allowed = append(allowed, p)
	}
	if err == nil && len(allowed) == 0 {
		err = errors.New("no encrypted VPN profiles")
	}
	if err != nil {
		_ = os.RemoveAll(stage)
		return "", nil, err
	}
	return stage, allowed, nil
}

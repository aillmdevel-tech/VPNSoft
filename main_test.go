package main

import (
	"context"
	"io"
	"net"
	"net/netip"
	"strconv"
	"testing"
	"time"
)

func TestRouteForRussianAndServiceDestinations(t *testing.T) {
	r := router{ranges: []netip.Prefix{netip.MustParsePrefix("77.88.0.0/18"), netip.MustParsePrefix("2a02:6b8::/29")}}
	cases := map[string]string{
		"yandex.ru": "direct", "example.su": "direct", "www.xn--e1afmkfd.xn--p1ai.": "direct",
		"77.88.21.11": "direct", "2a02:6b8::1": "direct", "192.168.0.2": "direct",
		"api.telegram.org": "telegram", "t.me": "telegram", "chatgpt.com": "chat",
		"platform.openai.com": "chat", "8.8.8.8": "proxy",
	}
	for host, want := range cases {
		if got := r.route(context.Background(), host); got != want {
			t.Errorf("%s selected %s, want %s", host, got, want)
		}
	}
}

func TestActiveAndFixedProfileRouting(t *testing.T) {
	for _, scenario := range []struct {
		name, manual, binding string
		fallback              bool
	}{
		{"automatic uses standby", "", "", true},
		{"manual blocks standby", "primary", "", false},
		{"protected app stays on its server", "primary", "192.0.2.13", true},
		{"any VPN obeys manual choice", "primary", "any", false},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			checkStandby(t, scenario.manual, scenario.binding, "", scenario.fallback)
		})
	}
}

func TestCityFallback(t *testing.T) {
	t.Run("next protocol on selected endpoint", func(t *testing.T) { checkStandby(t, "", "", "192.0.2.13", true) })
	t.Run("other endpoint excluded", func(t *testing.T) { checkStandby(t, "", "", "192.0.2.12", false) })
}

func TestMacAppsDenyDirectAndUnverifiedProfiles(t *testing.T) {
	router := router{profiles: []profile{{ID: "local", Kind: "external", Port: 1}}}
	for _, target := range []string{"127.0.0.1:80", "[::1]:80", "example.ru:443", "example.com:443"} {
		if _, err := router.dialPolicy(context.Background(), target, "mac-app"); err == nil || err.Error() != "no reachable upstream" {
			t.Fatalf("unexpected protected route for %s: %v", target, err)
		}
	}
}

func TestChromeYandexRuleIsScopedAndFailsClosed(t *testing.T) {
	r := router{yandexRule: true}
	for _, tc := range []struct{ target, binding, want string }{
		{"SsO.Passport.Yandex.RU.:443", "mac-app", "Yandex VPN profile unavailable"},
		{"ya.ru:443", "mac-app", "Yandex VPN profile unavailable"},
		{"yandex.md:443", "mac-app", "Yandex VPN profile unavailable"},
		{"notyandex.ru:443", "mac-app", "no reachable upstream"},
		{"yandex.ru.example.com:443", "mac-app", "no reachable upstream"},
		{"yandex.ru:443", "mac-claude", "no reachable upstream"},
	} {
		if _, err := r.dialPolicy(context.Background(), tc.target, tc.binding); err == nil || err.Error() != tc.want {
			t.Errorf("%s %s: got %v", tc.binding, tc.target, err)
		}
	}
}

func TestClaudeRejectsOtherRoutes(t *testing.T) {
	for _, scenario := range []struct {
		selected, endpoint string
		ready              bool
	}{
		{"", claudeServer, true},
		{"176.123.5.151", claudeServer, true},
		{claudeServer, "176.123.5.151", true},
		{claudeServer, claudeServer, false},
	} {
		probe, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		r := router{ready: scenario.ready, server: scenario.selected, servers: map[string]string{"p": scenario.selected},
			profiles: []profile{{ID: "p", Port: probe.Addr().(*net.TCPAddr).Port}}, appEngines: map[string]string{"p": scenario.endpoint}}
		r.selected[0] = "p"
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
		_, err = r.dialPolicy(ctx, "example.ru:443", "mac-claude")
		cancel()
		l := probe.(*net.TCPListener)
		l.SetDeadline(time.Now().Add(10 * time.Millisecond))
		conn, acceptErr := l.Accept()
		probe.Close()
		if conn != nil {
			conn.Close()
		}
		if err == nil || acceptErr == nil {
			t.Fatalf("unexpected upstream connection for %+v", scenario)
		}
	}
}

func checkStandby(t *testing.T, manual, binding, server string, fallback bool) {
	t.Helper()
	closed, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	closedPort := closed.Addr().(*net.TCPAddr).Port
	closed.Close()
	standby, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer standby.Close()
	port := standby.Addr().(*net.TCPAddr).Port
	observed := make(chan string, 1)
	go func() {
		conn, err := standby.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		defer close(observed)
		_ = conn.SetDeadline(time.Now().Add(time.Second))
		var header [4]byte
		if _, err := io.ReadFull(conn, header[:3]); err != nil {
			return
		}
		if _, err := conn.Write([]byte{5, 0}); err != nil {
			return
		}
		if _, err := io.ReadFull(conn, header[:]); err != nil {
			return
		}
		target, err := readTarget(conn, header[3])
		if err != nil {
			return
		}
		if _, err = conn.Write([]byte{5, 0, 0, 1, 0, 0, 0, 0, 0, 0}); err != nil {
			return
		}
		observed <- target
	}()
	r := router{
		profiles: []profile{{ID: "primary", Kind: "external", Port: closedPort}, {ID: "secondary", Kind: "external", Port: port}},
		health:   map[string]health{"primary": {Telegram: true}, "secondary": {Telegram: true}},
		selected: [3]string{"primary", "primary", ""}, ready: true,
		manual: manual, servers: map[string]string{"primary": "192.0.2.12", "secondary": "192.0.2.13"},
	}
	if server != "" {
		r.server = server
		r.servers["primary"] = server
		r.health["secondary"] = health{} // standby has recovered since the last probe
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	address := net.JoinHostPort("api.telegram.org", strconv.Itoa(443))
	conn, err := r.dialPolicy(ctx, address, binding)
	if !fallback {
		if conn != nil {
			conn.Close()
			t.Fatal("manual mode routed through standby")
		}
		if err == nil {
			t.Fatal("expected an unavailable selected profile")
		}
		return
	}
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()
	if server != "" && r.selected[1] != "secondary" {
		t.Fatal("working protocol not retained")
	}
	if got := <-observed; got != address {
		t.Fatalf("standby received %q, want %q", got, address)
	}
}

func TestVpnOnlyForbidsDirectFallback(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	ordinary := router{}
	conn, err := ordinary.dial(ctx, listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()
	protected := router{vpnOnly: true}
	conn, err = protected.dial(ctx, listener.Addr().String())
	if err == nil {
		conn.Close()
		t.Fatal("protected destination escaped through direct route")
	}
}

func TestMacTunnelRejectsRemoteUDPRelay(t *testing.T) {
	for _, tc := range []struct {
		host byte
		ok   bool
	}{{127, true}, {0, true}, {192, false}} {
		client, engine := net.Pipe()
		go func() {
			defer engine.Close()
			var b [10]byte
			if _, err := io.ReadFull(engine, b[:3]); err != nil {
				return
			}
			engine.Write([]byte{5, 0})
			if _, err := io.ReadFull(engine, b[:]); err != nil || b[1] != 3 {
				return
			}
			engine.Write([]byte{5, 0, 0, 1, tc.host, 0, 0, 0, 0x42, 0x42})
		}()
		addr, err := localUDPRelay(client, "")
		client.Close()
		if (err == nil) != tc.ok || tc.ok && !addr.Addr().IsLoopback() {
			t.Fatalf("host %d: %v %v", tc.host, addr, err)
		}
	}
}

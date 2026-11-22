package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"time"
)

// Bind Wi-Fi listeners to the actual Wi-Fi address and accept only on-link peers.
type subnetListener struct {
	net.Listener
	subnet netip.Prefix
}

func (l subnetListener) Accept() (net.Conn, error) {
	for {
		c, e := l.Listener.Accept()
		if e != nil {
			return nil, e
		}
		addr, ok := c.RemoteAddr().(*net.TCPAddr)
		if ok && l.subnet.Contains(addr.AddrPort().Addr().Unmap()) {
			return c, nil
		}
		c.Close()
	}
}
func stripHopHeaders(h http.Header) {
	for _, v := range h.Values("Connection") {
		for _, k := range strings.Split(v, ",") {
			h.Del(strings.TrimSpace(k))
		}
	}
	for _, k := range []string{"Connection", "Proxy-Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization", "TE", "Trailer", "Transfer-Encoding", "Upgrade"} {
		h.Del(k)
	}
}
func (r *router) httpProxy(viaVPN bool) *http.Server {
	binding := ""
	if viaVPN {
		binding = "any"
	}
	return r.httpProxyFor(binding)
}

func (r *router) httpProxyFor(binding string) *http.Server {
	dial := func(ctx context.Context, _, target string) (net.Conn, error) {
		return r.dialPolicy(ctx, target, binding)
	}
	transport := &http.Transport{DialContext: dial, DisableKeepAlives: true, ResponseHeaderTimeout: 30 * time.Second}
	localCallbacks := &http.Transport{DisableKeepAlives: true, ResponseHeaderTimeout: 10 * time.Second}
	handler := http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Method == http.MethodConnect {
			if _, _, e := net.SplitHostPort(req.Host); e != nil {
				http.Error(w, "Expected host:port", 400)
				return
			}
			ctx, cancel := context.WithTimeout(req.Context(), 16*time.Second)
			defer cancel()
			remote, e := dial(ctx, "tcp", req.Host)
			if e != nil {
				http.Error(w, "Upstream unavailable", 502)
				return
			}
			defer remote.Close()
			client, rw, e := w.(http.Hijacker).Hijack()
			if e != nil {
				return
			}
			defer client.Close()
			if _, e = rw.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); e != nil {
				return
			}
			if rw.Flush() != nil {
				return
			}
			relay(bufferedConn{client, rw.Reader}, remote)
			return
		}
		if req.URL.Scheme != "http" || req.URL.Host == "" {
			http.Error(w, "Expected HTTP proxy request", 400)
			return
		}
		out := req.Clone(req.Context())
		out.RequestURI = ""
		out.Host = req.URL.Host
		stripHopHeaders(out.Header)
		upstream := transport
		if binding == "mac-app" && out.URL.Hostname() == "127.0.0.1" {
			port, err := strconv.ParseUint(out.URL.Port(), 10, 16)
			if err != nil || port < 49152 || out.Method != http.MethodGet || out.URL.Path != "/cb" ||
				out.URL.User != nil || out.URL.Query().Get("state") == "" ||
				(out.URL.Query().Get("code") == "" && out.URL.Query().Get("error") == "") {
				http.Error(w, "Local callback unavailable", http.StatusForbidden)
				return
			}
			upstream = localCallbacks
		}
		resp, e := upstream.RoundTrip(out)
		if e != nil {
			http.Error(w, "Upstream unavailable", 502)
			return
		}
		defer resp.Body.Close()
		stripHopHeaders(resp.Header)
		for k, v := range resp.Header {
			w.Header()[k] = v
		}
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, resp.Body)
	})
	return &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 32768}
}
func (r *router) extraListeners(wifi string, socksPort, httpPort int) (func(), error) {
	var listeners []net.Listener
	closeAll := func() {
		for _, l := range listeners {
			l.Close()
		}
	}
	start := func(host string, port int, httpMode bool, subnet netip.Prefix) error {
		ln, e := net.Listen("tcp4", net.JoinHostPort(host, strconv.Itoa(port)))
		if e != nil {
			return e
		}
		lan := subnet.IsValid()
		if lan {
			ln = subnetListener{ln, subnet}
		}
		listeners = append(listeners, ln)
		if httpMode {
			s := r.httpProxy(lan)
			go s.Serve(ln)
		} else {
			go func() {
				for {
					c, e := ln.Accept()
					if e != nil {
						return
					}
					go r.acceptFrom(c, true)
				}
			}()
		}
		return nil
	}
	if httpPort != 0 {
		if e := start("127.0.0.1", httpPort, true, netip.Prefix{}); e != nil {
			return nil, e
		}
	}
	if wifi != "" && !r.vpnOnly && r.policy == nil {
		prefix, e := netip.ParsePrefix(wifi)
		if e != nil || !prefix.Addr().Is4() || !prefix.Addr().IsPrivate() || prefix.Bits() < 8 {
			closeAll()
			return nil, errors.New("invalid Wi-Fi address")
		}
		for _, port := range []int{socksPort, httpPort} {
			if port != 0 {
				if e = start(prefix.Addr().String(), port, port == httpPort, prefix.Masked()); e != nil {
					closeAll()
					return nil, e
				}
			}
		}
	}
	return closeAll, nil
}

// The packet bridge uses a fresh loopback port and secret each time the GUI
// starts the core. Ordinary SOCKS and LAN clients cannot request UDP relays.
func authenticateTunnel(c net.Conn, methods []byte, token string) bool {
	if !bytes.Contains(methods, []byte{2}) {
		c.Write([]byte{5, 255})
		return false
	}
	if _, err := c.Write([]byte{5, 2}); err != nil {
		return false
	}
	var ver [1]byte
	if _, err := io.ReadFull(c, ver[:]); err != nil || ver[0] != 1 {
		return false
	}
	user, e := socksString(c)
	if e != nil {
		return false
	}
	pass, e := socksString(c)
	ok := e == nil && user == "route" && subtle.ConstantTimeCompare([]byte(pass), []byte(token)) == 1
	if !ok {
		c.Write([]byte{1, 1})
		return false
	}
	_, e = c.Write([]byte{1, 0})
	return e == nil
}

// Both ends are local. Hand back only a loopback UDP relay from an eligible
// SOCKS engine and keep its control connection alive for this association.
func (r *router) udpTunnel(client net.Conn) {
	r.mu.RLock()
	selected := r.selected[0]
	r.mu.RUnlock()
	for _, primary := range []bool{true, false} {
		for _, p := range r.profiles {
			if r.androidTunToken != "" && r.appEngines[p.ID] == "" {
				continue
			}
			if (p.ID == selected) != primary || !r.accepts(p) || p.Kind == "external" || p.Kind == "amneziawg" || p.Kind == "naive" {
				continue
			}
			c, e := net.DialTimeout("tcp4", p.endpoint(), 400*time.Millisecond)
			if e != nil {
				continue
			}
			password := ""
			if _, ok := r.appEngines[p.ID]; ok {
				password = r.appSecret
			}
			c.SetDeadline(time.Now().Add(time.Second))
			addr, e := localUDPRelay(c, password)
			if e != nil {
				c.Close()
				continue
			}
			defer c.Close()
			head, e := connectHeader(addr.Addr().String(), int(addr.Port()))
			if e != nil {
				return
			}
			if _, e = client.Write(append([]byte{5, 0, 0}, head...)); e != nil {
				return
			}
			client.SetDeadline(time.Time{})
			c.SetDeadline(time.Time{})
			// Either control connection closing ends the other.
			done := make(chan struct{})
			go func() { io.Copy(io.Discard, c); client.Close(); close(done) }()
			io.Copy(io.Discard, client)
			c.Close()
			<-done
			return
		}
	}
	client.Write([]byte{5, 7, 0, 1, 0, 0, 0, 0, 0, 0})
}
func localUDPRelay(c net.Conn, password string) (netip.AddrPort, error) {
	bad := errors.New("local engine did not provide a UDP relay")
	var empty netip.AddrPort
	method := byte(0)
	if password != "" {
		method = 2
	}
	if _, e := c.Write([]byte{5, 1, method}); e != nil {
		return empty, e
	}
	var b [4]byte
	if _, e := io.ReadFull(c, b[:2]); e != nil || b[0] != 5 || b[1] != method {
		return empty, bad
	}
	if method == 2 {
		if e := socksClientAuth(c, "route", password); e != nil {
			return empty, e
		}
	}
	if _, e := c.Write([]byte{5, 3, 0, 1, 0, 0, 0, 0, 0, 0}); e != nil {
		return empty, e
	}
	if _, e := io.ReadFull(c, b[:]); e != nil || b[0] != 5 || b[1] != 0 {
		return empty, bad
	}
	text, e := readTarget(c, b[3])
	if e != nil {
		return empty, e
	}
	addr, e := netip.ParseAddrPort(text)
	if e != nil || addr.Port() == 0 {
		return empty, bad
	}
	if addr.Addr().IsUnspecified() {
		addr = netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), addr.Port())
	}
	if !addr.Addr().IsLoopback() {
		return empty, bad
	}
	return addr, nil
}

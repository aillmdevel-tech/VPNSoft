package main

import (
	"io"
	"net"
	"testing"
	"time"
)

func TestAndroidUDPRequiresAuthenticatedTun(t *testing.T) {
	for _, tc := range []struct {
		name, password string
		lan            bool
		wantMethod     byte
	}{
		{"ordinary proxy", "", false, 0},
		{"LAN cannot authenticate as TUN", "private", true, 255},
		{"invalid TUN key", "incorrect", false, 2},
		{"no eligible VPN engine", "private", false, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client, server := net.Pipe()
			defer client.Close()
			client.SetDeadline(time.Now().Add(time.Second))
			r := router{androidTunToken: "private"}
			go r.acceptFrom(server, tc.lan)
			method := byte(0)
			if tc.password != "" {
				method = 2
			}
			client.Write([]byte{5, 1, method})
			var reply [2]byte
			if _, err := io.ReadFull(client, reply[:]); err != nil || reply != [2]byte{5, tc.wantMethod} {
				t.Fatalf("method %v: %v", reply, err)
			}
			if tc.wantMethod == 255 {
				return
			}
			if method == 2 {
				err := socksClientAuth(client, "route", tc.password)
				if tc.password != "private" {
					if err == nil {
						t.Fatal("accepted wrong key")
					}
					return
				}
				if err != nil {
					t.Fatal(err)
				}
			}
			client.Write([]byte{5, 3, 0, 1, 0, 0, 0, 0, 0, 0})
			var response [10]byte
			if _, err := io.ReadFull(client, response[:]); err != nil || response[1] != 7 {
				t.Fatalf("expected disabled UDP, reply %v: %v", response, err)
			}
		})
	}
}

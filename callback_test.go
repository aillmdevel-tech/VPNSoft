package main

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

func TestMacAppLocalCallback(t *testing.T) {
	calls := 0
	receiver := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		calls++
		if req.URL.RequestURI() != "/cb?code=sample&state=sample" {
			t.Error("unexpected callback")
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer receiver.Close()
	proxy := httptest.NewServer((&router{}).httpProxyFor("mac-app").Handler)
	defer proxy.Close()
	address, err := url.Parse(proxy.URL)
	if err != nil {
		t.Fatal(err)
	}
	client := http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(address)}}
	for path, want := range map[string]int{"/cb?code=sample&state=sample": 204, "/other": 403} {
		res, err := client.Get(receiver.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != want {
			t.Errorf("%s: got %d want %d", path, res.StatusCode, want)
		}
	}
	if calls != 1 {
		t.Fatalf("local requests: %d", calls)
	}
}

package main

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestProfileLocationUsesProviderPrefixes(t *testing.T) {
	for host, expected := range map[string]string{
		"131.123.37.117":       "sofia",
		"132.243.161.102":      "zurich",
		"176.123.5.151":        "chisinau",
		"::ffff:132.243.161.7": "zurich",
		"132.243.160.102":      "",
		"185.216.44.33":        "vilnius",
		"185.216.44.34":        "",
		"example.com":          "",
	} {
		if got := profileLocation(host); got != expected {
			t.Errorf("%s: location %q, expected %q", host, got, expected)
		}
	}
}

func TestEnabledProfilesExcludeGroupBeforeRouting(t *testing.T) {
	dir := t.TempDir()
	profiles := []profile{{ID: "one", Kind: "naive"}, {ID: "two", Kind: "naive"}, {ID: "three", Kind: "naive"}, {ID: "hidden", Kind: "naive", Hidden: true}, {ID: "local", Kind: "external"}}
	for _, p := range profiles[:4] {
		host := "alpha.example"
		if p.ID == "three" {
			host = "beta.example"
		}
		if err := os.WriteFile(filepath.Join(dir, p.ID+".json"), []byte(`{"proxy":"https://`+host+`"}`), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		keys []string
		want []profile
	}{
		{nil, profiles},
		{[]string{"host:alpha.example"}, []profile{profiles[2], profiles[4]}},
		{[]string{"profile:hidden"}, []profile{profiles[0], profiles[1], profiles[2], profiles[4]}},
		{[]string{"host:alpha.example", "host:beta.example", "profile:local"}, []profile{}},
	} {
		if got := enabledProfiles(dir, profiles, tc.keys); !reflect.DeepEqual(got, tc.want) {
			t.Fatalf("%v: got %v", tc.keys, got)
		}
	}
}

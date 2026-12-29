package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const validConfig = `{
  "hub": "http://127.0.0.1:8787",
  "agents": {
    "dev": {
      "hermes": "http://127.0.0.1:8642",
      "profile": "dev",
      "key_env": "RAMAL_HERMES_DEV_KEY",
      "tasks_from": ["claude-code"],
      "sessions_to": ["duet"],
      "shared_sessions": ["s1"]
    }
  }
}`

func TestConfigOpensOnlyWhatItNames(t *testing.T) {
	config, err := parseConfig([]byte(validConfig))
	if err != nil {
		t.Fatal(err)
	}
	dev := config.Agents["dev"]
	if !dev.acceptsTasksFrom("claude-code") || dev.acceptsTasksFrom("duet") {
		t.Error("tasks_from is not respected")
	}
	if !dev.showsSessionsTo("duet") || dev.showsSessionsTo("claude-code") {
		t.Error("sessions_to is not respected")
	}
	if !dev.shares("s1") || dev.shares("s2") || dev.shares("*") || dev.shares("") {
		t.Error("shared_sessions is not respected")
	}
	if (Agent{}).shares("s1") || (Agent{}).acceptsTasksFrom("") {
		t.Error("an empty list must close everything")
	}
	all := Agent{SharedSessions: []string{"*"}}
	if !all.shares("s2") || all.shares("../x") || all.shares("a/b") || all.shares("a?b") {
		t.Error(`"*" must share every real id and nothing else`)
	}
}

func TestConfigMistakesAreRefused(t *testing.T) {
	cases := map[string][3]string{
		"unknown field":         {`"shared_sessions"`, `"shared_session"`, "shared_session"},
		"key instead of name":   {`"RAMAL_HERMES_DEV_KEY"`, `"sk-live-abc123"`, "NAME of an environment variable"},
		"hermes elsewhere":      {`http://127.0.0.1:8642`, `http://192.168.0.9:8642`, "must be on this computer"},
		"hermes look-alike":     {`http://127.0.0.1:8642`, `http://127.0.0.1.evil.example`, "must be on this computer"},
		"hermes with user":      {`http://127.0.0.1:8642`, `http://a:b@127.0.0.1:8642`, "only the address"},
		"hub without https":     {`http://127.0.0.1:8787`, `http://hub.example`, "https"},
		"hub with path":         {`http://127.0.0.1:8787`, `http://127.0.0.1:8787/mcp`, "only the address"},
		"not an address":        {`http://127.0.0.1:8787`, `127.0.0.1:8787`, "must be an address"},
		"everyone sends":        {`["claude-code"]`, `["*"]`, "not an agent id"},
		"profile leaves path":   {`"profile": "dev"`, `"profile": "../x"`, "profile"},
		"session leaves path":   {`["s1"]`, `["../s1"]`, "not a session id"},
		"bad agent id":          {`"dev": {`, `"Dev": {`, "lowercase"},
		"text after the object": {"\n}", "\n} {}", "after the end"},
	}
	for name, change := range cases {
		text := strings.Replace(validConfig, change[0], change[1], 1)
		if name == "text after the object" {
			text = validConfig + "{}"
		}
		if text == validConfig {
			t.Fatalf("%s: the case changes nothing", name)
		}
		_, err := parseConfig([]byte(text))
		if err == nil || !strings.Contains(err.Error(), change[2]) {
			t.Errorf("%s: got %v", name, err)
		}
		if err != nil && strings.Contains(err.Error(), "sk-live") {
			t.Errorf("%s: the error repeats a possible key", name)
		}
	}
	for _, hub := range []string{"https://hub.example", "http://localhost:1", "http://[::1]:1"} {
		if err := checkHubURL(hub); err != nil {
			t.Errorf("%s: %v", hub, err)
		}
	}
}

func TestShareAndUnshareChangeTheFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "connector.json")
	if err := os.WriteFile(path, []byte(validConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("RAMAL_CONFIG", path)
	shared := func() string {
		config, err := loadConfig(path)
		if err != nil {
			t.Fatal(err)
		}
		return strings.Join(config.Agents["dev"].SharedSessions, ",")
	}
	steps := []struct {
		session string
		share   bool
		want    string
		fails   bool
	}{
		{"s2", true, "s1,s2", false},
		{"s2", true, "s1,s2", false},
		{"s1", false, "s2", false},
		{"../x", true, "s2", true},
		{"*", true, "s2,*", false},
		{"s2", false, "s2,*", true},
		{"*", false, "s2", false},
	}
	for _, step := range steps {
		err := changeSharing("dev", step.session, step.share)
		if (err != nil) != step.fails || shared() != step.want {
			t.Errorf("share=%v %q: got %q, %v", step.share, step.session, shared(), err)
		}
	}
	if err := changeSharing("ghost", "s1", true); err == nil {
		t.Error("an unknown agent must be an error")
	}
	if info, _ := os.Stat(path); info.Mode().Perm() != 0o600 {
		t.Errorf("the file became %v", info.Mode())
	}
}

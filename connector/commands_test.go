package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func setupWait(t *testing.T, h *fakeHub) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CACHE_HOME", "")
	t.Setenv("RAMAL_HUB", h.URL)
	t.Setenv("RAMAL_TOKEN", "rml_test")
	before := waitBackoff
	waitBackoff = 5 * time.Millisecond
	t.Cleanup(func() { waitBackoff = before })
}

func wait(ctx context.Context, session string) (int, string) {
	var stderr bytes.Buffer
	code := waitForNews(ctx, strings.NewReader(`{"session_id":"`+session+`"}`), &stderr)
	return code, stderr.String()
}

func TestWaitWakesClaudeOnlyWithCounts(t *testing.T) {
	h := newFakeHub(t)
	setupWait(t, h)
	h.news = []waitReply{{}, {}, {ToDo: 1, Results: 2}}
	code, said := wait(t.Context(), "a")
	want := "Ramal: tasks you sent that finished: 2, new tasks for you: 1. Call ramal_check_inbox to see them.\n"
	if code != 2 || said != want {
		t.Errorf("got %d %q", code, said)
	}
}

func TestWaitSurvivesAHubThatIsAway(t *testing.T) {
	h := newFakeHub(t)
	setupWait(t, h)
	h.refuse = 502
	time.AfterFunc(50*time.Millisecond, func() {
		h.set(func() { h.refuse, h.news = 0, []waitReply{{Results: 1}} })
	})
	if code, _ := wait(t.Context(), "a"); code != 2 {
		t.Errorf("got %d", code)
	}
}

func TestWaitNeverWakesClaudeForAProblem(t *testing.T) {
	h := newFakeHub(t)
	setupWait(t, h)
	h.refuse = 401
	if code, said := wait(t.Context(), "a"); code != 0 || !strings.Contains(said, "The hub says no.") {
		t.Errorf("wrong token: %d %q", code, said)
	}
	t.Setenv("RAMAL_HUB", "http://hub.example")
	if code, said := wait(t.Context(), "a"); code != 0 || !strings.Contains(said, "https") {
		t.Errorf("hub without https: %d %q", code, said)
	}
	t.Setenv("RAMAL_TOKEN", "")
	t.Setenv("RAMAL_HUB", "")
	if code, said := wait(t.Context(), "a"); code != 0 || !strings.Contains(said, "RAMAL_TOKEN") {
		t.Errorf("no token: %d %q", code, said)
	}
}

func TestOneWaitPerSession(t *testing.T) {
	h := newFakeHub(t)
	setupWait(t, h)
	ctx, cancel := context.WithCancel(t.Context())
	first := make(chan int, 1)
	go func() { code, _ := wait(ctx, "a"); first <- code }()
	eventually(t, "the first wait", func() bool { h.mu.Lock(); defer h.mu.Unlock(); return h.polls > 0 })

	if code, _ := wait(t.Context(), "a"); code != 0 {
		t.Errorf("a second wait for the same session: %d", code)
	}
	h.set(func() { h.news = []waitReply{{Results: 1}, {Results: 1}} })
	if code, _ := wait(t.Context(), "b"); code != 2 {
		t.Errorf("another session must wait on its own: %d", code)
	}
	cancel()
	<-first
	h.set(func() { h.news = []waitReply{{Results: 1}} })
	if code, _ := wait(t.Context(), "a"); code != 2 {
		t.Errorf("the lock stayed after the wait ended: %d", code)
	}
}

func runDoctor(t *testing.T, h *fakeHub, change func(*Config), mode string) (int, string) {
	t.Helper()
	config, err := parseConfig([]byte(validConfig))
	if err != nil {
		t.Fatal(err)
	}
	config.Hub = h.URL
	change(config)
	dir := t.TempDir()
	path := filepath.Join(dir, "connector.json")
	if err := config.save(path); err != nil {
		t.Fatal(err)
	}
	// Never the real Hermes of this computer.
	script := "#!/bin/sh\n[ \"$*\" = \"-p dev config get approvals.mode\" ] && echo " + mode + "\n"
	if err := os.WriteFile(filepath.Join(dir, "hermes"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	t.Setenv("RAMAL_CONFIG", path)
	var out bytes.Buffer
	return doctor(t.Context(), &out), out.String()
}

func TestDoctor(t *testing.T) {
	cases := map[string]struct {
		change  func(*testing.T, *fakeHermes, *fakeHub, *Config)
		mode    string
		code    int
		says    []string
		neverIn string
	}{
		"all good":       {nil, "manual", 0, []string{`knows this connector as "laptop"`, "wait for your approval", "1 shared session(s) can be read by duet", "tasks from claude-code start without asking you"}, "FAIL"},
		"smart approval": {nil, "smart", 0, []string{`approvals.mode is "smart"`, "hermes -p dev config set approvals.mode manual"}, "FAIL"},
		"wrong key": {func(t *testing.T, _ *fakeHermes, _ *fakeHub, _ *Config) {
			t.Setenv("RAMAL_HERMES_DEV_KEY", "wrong-key-99")
		}, "manual", 1, []string{"refused the key in RAMAL_HERMES_DEV_KEY"}, "wrong-key-99"},
		"no key":        {func(t *testing.T, _ *fakeHermes, _ *fakeHub, _ *Config) { t.Setenv("RAMAL_HERMES_DEV_KEY", "") }, "manual", 1, []string{"RAMAL_HERMES_DEV_KEY is empty"}, "@"},
		"no token":      {func(t *testing.T, _ *fakeHermes, _ *fakeHub, _ *Config) { t.Setenv(tokenEnv, "") }, "manual", 1, []string{"connector add"}, "@"},
		"hermes is off": {func(_ *testing.T, f *fakeHermes, _ *fakeHub, _ *Config) { f.Close() }, "manual", 1, []string{"API_SERVER_ENABLED=true"}, "@"},
		"hub is off":    {func(_ *testing.T, _ *fakeHermes, h *fakeHub, _ *Config) { h.Close() }, "manual", 1, []string{"Is it running?", "Hermes profile"}, "does not know"},
		"old hermes":    {func(_ *testing.T, f *fakeHermes, _ *fakeHub, _ *Config) { f.features = object{} }, "manual", 1, []string{"too old"}, "@"},
		"no profile": {func(_ *testing.T, _ *fakeHermes, _ *fakeHub, c *Config) {
			agent := c.Agents["dev"]
			agent.Profile = "ghost"
			c.Agents["dev"] = agent
		}, "manual", 1, []string{`no profile "ghost"`}, "@"},
		"not in the hub": {func(_ *testing.T, _ *fakeHermes, _ *fakeHub, c *Config) {
			c.Agents["other"] = c.Agents["dev"]
			delete(c.Agents, "dev")
		}, "manual", 1, []string{"other: the hub does not know", "warn  dev: the hub expects"}, "@"},
		"everything shared": {func(_ *testing.T, _ *fakeHermes, _ *fakeHub, c *Config) {
			agent := c.Agents["dev"]
			agent.SharedSessions = []string{"*"}
			c.Agents["dev"] = agent
		}, "manual", 0, []string{"EVERY session"}, "FAIL"},
	}
	for name, item := range cases {
		t.Run(name, func(t *testing.T) {
			f, h := newFakeHermes(t), newFakeHub(t)
			t.Setenv(tokenEnv, "rmc_test-token-1234")
			t.Setenv("RAMAL_HERMES_DEV_KEY", testKey)
			code, said := runDoctor(t, h, func(c *Config) {
				agent := c.Agents["dev"]
				agent.Hermes = f.URL
				c.Agents["dev"] = agent
				if item.change != nil {
					item.change(t, f, h, c)
				}
			}, item.mode)
			if code != item.code {
				t.Errorf("exit code %d", code)
			}
			for _, text := range item.says {
				if !strings.Contains(said, text) {
					t.Errorf("does not say %q", text)
				}
			}
			for _, text := range []string{item.neverIn, testKey, "rmc_test-token-1234"} {
				if strings.Contains(said, text) {
					t.Errorf("must not say %q", text)
				}
			}
			if t.Failed() {
				t.Log("\n" + said)
			}
		})
	}
}

func TestExamplesAreValid(t *testing.T) {
	if _, err := loadConfig("examples/connector.json"); err != nil {
		t.Error(err)
	}
	data, err := os.ReadFile("examples/claude-code-settings.json")
	if err != nil || !json.Valid(data) {
		t.Errorf("claude-code-settings.json: %v", err)
	}
}

func TestSessionsCommandShowsWhatIsShared(t *testing.T) {
	f := newFakeHermes(t)
	f.add("s1", "Login \x1b[31mred", 1_000)
	f.add("s2", "Private", 2_000)
	config, _ := parseConfig([]byte(validConfig))
	agent := config.Agents["dev"]
	agent.Hermes = f.URL
	config.Agents["dev"] = agent
	path := filepath.Join(t.TempDir(), "connector.json")
	if err := config.save(path); err != nil {
		t.Fatal(err)
	}
	t.Setenv("RAMAL_CONFIG", path)
	t.Setenv("RAMAL_HERMES_DEV_KEY", testKey)
	var stdout, stderr bytes.Buffer
	if code := run(t.Context(), []string{"sessions", "dev"}, nil, &stdout, &stderr); code != 0 {
		t.Fatal(stderr.String())
	}
	lines := strings.Split(stdout.String(), "\n")
	if !strings.HasPrefix(lines[1], "no      s2") || !strings.HasPrefix(lines[2], "yes     s1") || strings.Contains(stdout.String(), "\x1b") {
		t.Errorf("got\n%s", stdout.String())
	}
	if code := run(t.Context(), []string{"sessions"}, nil, &stdout, &stderr); code != 2 {
		t.Errorf("missing argument: exit code %d", code)
	}
}

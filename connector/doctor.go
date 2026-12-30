package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"os"
	"os/exec"
	"slices"
	"strings"
	"time"
)

// report prints one line per check and remembers whether anything blocks the connector.
type report struct {
	out    io.Writer
	failed bool
}

func (r *report) ok(format string, args ...any)   { r.line("ok", format, args) }
func (r *report) warn(format string, args ...any) { r.line("warn", format, args) }
func (r *report) fail(format string, args ...any) { r.failed = true; r.line("FAIL", format, args) }

func (r *report) line(level, format string, args []any) {
	fmt.Fprintf(r.out, "%-5s %s\n", level, fmt.Sprintf(format, args...))
}

// doctor checks everything a task or a session needs, and says how to fix what is wrong.
func doctor(ctx context.Context, stdout io.Writer) int {
	r := &report{out: stdout}
	config, err := loadConfig(configPath())
	if err != nil {
		r.fail("%v", err)
		return 1
	}
	r.ok("config: %s", configPath())
	served := checkHub(ctx, r, config)
	for _, id := range slices.Sorted(maps.Keys(config.Agents)) {
		agent := config.Agents[id]
		if served != nil && !slices.Contains(served, id) {
			r.fail("%s: the hub does not know that this connector serves it. Create it there with: npm run -s admin -- agent add %s --connector <this connector> …", id, id)
		}
		checkAgent(ctx, r, id, agent)
	}
	for _, id := range served {
		if _, known := config.Agents[id]; !known {
			r.warn("%s: the hub expects this connector to serve it, but it is not in the config", id)
		}
	}
	if r.failed {
		return 1
	}
	return 0
}

// checkHub returns the agents the hub gives to this connector, or nil when it could not ask.
func checkHub(ctx context.Context, r *report, config *Config) []string {
	token := os.Getenv(tokenEnv)
	if token == "" {
		r.fail("hub: %s is empty. Create a token in the hub: npm run -s admin -- connector add <id>", tokenEnv)
		return nil
	}
	hello, err := newHubClient(config.Hub, token).hello(ctx)
	var refused *hubError
	switch {
	case errors.As(err, &refused):
		r.fail("hub: %s", refused.Message)
		return nil
	case err != nil:
		r.fail("hub: no answer from %s. Is it running? (%v)", config.Hub, err)
		return nil
	}
	r.ok("hub: %s knows this connector as %q", config.Hub, hello.ConnectorID)
	return append([]string{}, hello.Agents...)
}

func checkAgent(ctx context.Context, r *report, id string, agent Agent) {
	if os.Getenv(agent.KeyEnv) == "" {
		r.fail("%s: %s is empty. It must hold the API_SERVER_KEY of the Hermes profile %q", id, agent.KeyEnv, agent.Profile)
		return
	}
	features, err := openHermes(agent).check(ctx)
	var refused *hermesError
	switch {
	case hasStatus(err, http.StatusUnauthorized):
		r.fail("%s: Hermes refused the key in %s. It must be the API_SERVER_KEY of the profile %q", id, agent.KeyEnv, agent.Profile)
	case hasStatus(err, http.StatusNotFound):
		r.fail("%s: Hermes has no profile %q with its API on", id, agent.Profile)
	case errors.As(err, &refused):
		r.fail("%s: %v", id, err)
	case err != nil:
		r.fail("%s: no answer from Hermes at %s. Set API_SERVER_ENABLED=true and run: hermes gateway run (%v)", id, agent.Hermes, err)
	case !features.RunSubmission || !features.SessionResources || !features.RunsIdempotency.Supported:
		r.fail("%s: this Hermes is too old for Ramal. Update it", id)
	default:
		r.ok("%s: Hermes profile %q answers", id, agent.Profile)
	}
	if err != nil {
		return
	}
	checkApprovals(ctx, r, id, agent)
	describeAccess(r, id, agent)
}

// checkApprovals asks Hermes itself, because its API does not show this setting.
func checkApprovals(ctx context.Context, r *report, id string, agent Agent) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	output, err := exec.CommandContext(ctx, "hermes", "-p", agent.Profile, "config", "get", "approvals.mode").Output()
	mode := strings.TrimSpace(string(output))
	fix := fmt.Sprintf("hermes -p %s config set approvals.mode manual", agent.Profile)
	switch {
	case err != nil:
		r.warn("%s: could not read approvals.mode. Make sure it is manual: %s", id, fix)
	case mode != "manual":
		r.warn("%s: approvals.mode is %q, so a model may approve dangerous commands. To always be asked: %s", id, printable(mode), fix)
	default:
		r.ok("%s: dangerous commands wait for your approval", id)
	}
}

func describeAccess(r *report, id string, agent Agent) {
	if len(agent.TasksFrom) == 0 {
		r.ok("%s: accepts no tasks", id)
	} else {
		r.ok("%s: accepts tasks from %s. Each one waits for your approval, unless the hub trusts the pair", id, strings.Join(agent.TasksFrom, ", "))
	}
	switch {
	case len(agent.SessionsTo) == 0 || len(agent.SharedSessions) == 0:
		r.ok("%s: shares no sessions", id)
	case agent.sharesAll():
		r.warn("%s: EVERY session, also future ones, can be read by %s", id, strings.Join(agent.SessionsTo, ", "))
	default:
		r.ok("%s: %d shared session(s) can be read by %s", id, len(agent.SharedSessions), strings.Join(agent.SessionsTo, ", "))
	}
}

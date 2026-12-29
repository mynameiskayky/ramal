package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
)

// Config says which hub to call and what each local agent allows. It never holds a secret,
// only the name of the environment variable that does.
type Config struct {
	Hub    string           `json:"hub"`
	Agents map[string]Agent `json:"agents"`
}

// Agent is one Hermes profile. Everything is closed until it is listed here,
// so a hacked hub still cannot reach what this file does not name.
type Agent struct {
	Hermes         string   `json:"hermes"`
	Profile        string   `json:"profile"`
	KeyEnv         string   `json:"key_env"`
	TasksFrom      []string `json:"tasks_from"`
	SessionsTo     []string `json:"sessions_to"`
	SharedSessions []string `json:"shared_sessions"`
}

const allSessions = "*"

var (
	agentIDPattern   = regexp.MustCompile(`^[a-z][a-z0-9-]{1,31}$`)
	profilePattern   = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	envNamePattern   = regexp.MustCompile(`^[A-Z_][A-Z0-9_]*$`)
	sessionIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$`)
)

func (a Agent) acceptsTasksFrom(sender string) bool { return slices.Contains(a.TasksFrom, sender) }

func (a Agent) showsSessionsTo(viewer string) bool { return slices.Contains(a.SessionsTo, viewer) }

func (a Agent) sharesAll() bool { return slices.Contains(a.SharedSessions, allSessions) }

func (a Agent) shares(session string) bool {
	return sessionIDPattern.MatchString(session) && (a.sharesAll() || slices.Contains(a.SharedSessions, session))
}

func configPath() string {
	if path := os.Getenv("RAMAL_CONFIG"); path != "" {
		return path
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "ramal.json"
	}
	return filepath.Join(home, ".config", "ramal", "connector.json")
}

func loadConfig(path string) (*Config, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("there is no config file at %s. See connector/examples/connector.json", path)
	}
	if err != nil {
		return nil, err
	}
	config, err := parseConfig(data)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	return config, nil
}

func parseConfig(data []byte) (*Config, error) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	// A misspelled field would silently open or close something, so it is an error.
	decoder.DisallowUnknownFields()
	var config Config
	if err := decoder.Decode(&config); err != nil {
		return nil, fmt.Errorf("not a valid config: %w", err)
	}
	if _, err := decoder.Token(); err != io.EOF {
		return nil, errors.New("not a valid config: there is something after the end of the JSON")
	}
	if err := config.validate(); err != nil {
		return nil, err
	}
	return &config, nil
}

func (c *Config) validate() error {
	if err := checkHubURL(c.Hub); err != nil {
		return fmt.Errorf(`"hub": %w`, err)
	}
	if len(c.Agents) == 0 {
		return errors.New(`"agents" is empty, so there is nothing to connect`)
	}
	for id, agent := range c.Agents {
		if err := agent.validate(); err != nil {
			return fmt.Errorf("agent %q: %w", id, err)
		}
		if !agentIDPattern.MatchString(id) {
			return fmt.Errorf("agent %q: an id needs 2 to 32 lowercase letters, digits or hyphens, starting with a letter", id)
		}
	}
	return nil
}

func (a Agent) validate() error {
	if err := checkLoopbackURL(a.Hermes); err != nil {
		return fmt.Errorf(`"hermes": %w`, err)
	}
	if !profilePattern.MatchString(a.Profile) {
		return fmt.Errorf(`"profile": %q is not a Hermes profile name`, a.Profile)
	}
	if !envNamePattern.MatchString(a.KeyEnv) {
		// The value is not repeated: it may be the key itself, pasted by mistake.
		return errors.New(`"key_env" must be the NAME of an environment variable, such as RAMAL_HERMES_DEV_KEY, never the key`)
	}
	for _, id := range slices.Concat(a.TasksFrom, a.SessionsTo) {
		if !agentIDPattern.MatchString(id) {
			return fmt.Errorf("%q is not an agent id. List each agent by its id", id)
		}
	}
	for _, id := range a.SharedSessions {
		if id != allSessions && !sessionIDPattern.MatchString(id) {
			return fmt.Errorf(`"shared_sessions": %q is not a session id. Use ids, or "*" for all of them`, id)
		}
	}
	return nil
}

// checkHubURL refuses plain http across a network, where the token would travel in the open.
func checkHubURL(raw string) error {
	address, err := parseBaseURL(raw)
	if err != nil {
		return err
	}
	if address.Scheme != "https" && !isLoopback(address.Hostname()) {
		return errors.New("must use https, except for a hub on this computer")
	}
	return nil
}

// checkLoopbackURL keeps the Hermes key, which can run commands, on this computer.
func checkLoopbackURL(raw string) error {
	address, err := parseBaseURL(raw)
	if err != nil {
		return err
	}
	if !isLoopback(address.Hostname()) {
		return errors.New("must be on this computer, such as http://127.0.0.1:8642. Run the connector where Hermes runs")
	}
	return nil
}

func parseBaseURL(raw string) (*url.URL, error) {
	address, err := url.Parse(raw)
	if err != nil || (address.Scheme != "http" && address.Scheme != "https") || address.Hostname() == "" {
		return nil, errors.New("must be an address such as http://127.0.0.1:8787")
	}
	if address.User != nil || address.RawQuery != "" || address.Fragment != "" || (address.Path != "" && address.Path != "/") {
		return nil, errors.New("must be only the address, without user, path or query")
	}
	return address, nil
}

func isLoopback(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// save replaces the file in one step, so the running connector never reads half of it.
func (c *Config) save(path string) error {
	data, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	temporary, err := os.CreateTemp(filepath.Dir(path), ".ramal-*")
	if err != nil {
		return err
	}
	defer os.Remove(temporary.Name())
	if _, err := temporary.Write(append(data, '\n')); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	return os.Rename(temporary.Name(), path)
}

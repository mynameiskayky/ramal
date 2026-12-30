// Command ramal connects the agents of this computer to a Ramal hub. It only calls out,
// so nothing on this computer has to accept connections from outside.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"slices"
	"syscall"
	"text/tabwriter"
)

const usage = `Usage: ramal <command>

  connect                    answer the hub for the agents in the config
  doctor                     check that everything is ready, and what to fix
  sessions <agent>           list the sessions of an agent and which are shared
  share <agent> <session>    let the agents in sessions_to read a session ("*" for all)
  unshare <agent> <session>  take that back
  wait                       wait for news, for the Claude Code hook

The config is the file in RAMAL_CONFIG, or ~/.config/ramal/connector.json.
Secrets come from environment variables: RAMAL_CONNECTOR_TOKEN for connect and doctor,
RAMAL_TOKEN and RAMAL_HUB for wait, and the key_env of each agent.
`

const tokenEnv = "RAMAL_CONNECTOR_TOKEN"

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	code := run(ctx, os.Args[1:], os.Stdin, os.Stdout, os.Stderr)
	stop()
	os.Exit(code)
}

func run(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	command := ""
	if len(args) > 0 {
		command = args[0]
	}
	var err error
	switch {
	case command == "wait" && len(args) == 1:
		return waitForNews(ctx, stdin, stderr)
	case command == "doctor" && len(args) == 1:
		return doctor(ctx, stdout)
	case command == "connect" && len(args) == 1:
		err = connect(ctx, stderr)
	case command == "sessions" && len(args) == 2:
		err = printSessions(ctx, stdout, args[1])
	case command == "share" && len(args) == 3:
		err = changeSharing(args[1], args[2], true)
	case command == "unshare" && len(args) == 3:
		err = changeSharing(args[1], args[2], false)
	case command == "help" || command == "--help" || command == "-h":
		fmt.Fprint(stdout, usage)
	default:
		fmt.Fprint(stderr, usage)
		return 2
	}
	if err != nil {
		fmt.Fprintf(stderr, "ramal: %v\n", err)
		return 1
	}
	return 0
}

func connect(ctx context.Context, stderr io.Writer) error {
	path := configPath()
	config, err := loadConfig(path)
	if err != nil {
		return err
	}
	token := os.Getenv(tokenEnv)
	if token == "" {
		return errors.New(tokenEnv + " is empty. Create a token in the hub: npm run -s admin -- connector add <id>")
	}
	for id, agent := range config.Agents {
		if os.Getenv(agent.KeyEnv) == "" {
			return fmt.Errorf("agent %q: %s is empty. It must hold the API_SERVER_KEY of that Hermes profile", id, agent.KeyEnv)
		}
	}
	computer, err := computerID()
	if err != nil {
		return err
	}
	lock, err := lockConnector(token)
	if err != nil {
		return err
	}
	defer lock.Close()
	hub := newHubClient(config.Hub, token)
	hub.computer = computer
	logger := log.New(stderr, "ramal: ", log.LstdFlags)
	load := func() (*Config, error) { return loadConfig(path) }
	return newConnector(hub, load, logger).run(ctx)
}

func findAgent(id string) (*Config, Agent, error) {
	config, err := loadConfig(configPath())
	if err != nil {
		return nil, Agent{}, err
	}
	agent, ok := config.Agents[id]
	if !ok {
		return nil, Agent{}, fmt.Errorf("there is no agent %q in %s", id, configPath())
	}
	return config, agent, nil
}

func printSessions(ctx context.Context, stdout io.Writer, id string) error {
	_, agent, err := findAgent(id)
	if err != nil {
		return err
	}
	local := openHermes(agent)
	sessions, err := local.allSessions(ctx, func(hermesSession) bool { return true })
	if err != nil {
		return fmt.Errorf("could not read the sessions of %q. Try: ramal doctor (%w)", id, err)
	}
	table := tabwriter.NewWriter(stdout, 0, 0, 2, ' ', 0)
	fmt.Fprintln(table, "SHARED\tSESSION\tLAST ACTIVE\tTITLE")
	for _, session := range sessions {
		shared := "no"
		if agent.shares(session.ID) {
			shared = "yes"
		}
		summary := local.summarize(session)
		fmt.Fprintf(table, "%s\t%s\t%s\t%s\n", shared, session.ID, summary.LastActiveAt, printable(summary.Title))
	}
	return table.Flush()
}

// printable drops control characters, which could move the cursor or change colors in a terminal.
func printable(text string) string {
	clean := []rune{}
	for _, r := range text {
		if r < ' ' || (r >= 0x7f && r < 0xa0) {
			r = ' '
		}
		clean = append(clean, r)
	}
	return string(clean)
}

func changeSharing(id, session string, share bool) error {
	config, agent, err := findAgent(id)
	if err != nil {
		return err
	}
	agent.SharedSessions = slices.DeleteFunc(agent.SharedSessions, func(known string) bool { return known == session })
	if share {
		agent.SharedSessions = append(agent.SharedSessions, session)
	} else if agent.sharesAll() {
		return errors.New(`every session of this agent is shared by "*". Unshare "*" first, then share the ones you want`)
	}
	config.Agents[id] = agent
	if err := config.validate(); err != nil {
		return err
	}
	return config.save(configPath())
}

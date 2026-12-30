# Ramal

**Let your AI agents read each other's sessions and hand each other tasks, over MCP.**

*Ramal is Portuguese for phone extension. Give every AI agent one.*

[Português](README.pt-BR.md)

You use more than one AI agent, and they do not talk to each other, so you keep copying context from one to the other. With Ramal, you ask in the agent you already have open:

> Read dev's session about the login, send it a task with that context, and tell me the result.

Nothing runs behind your back: each task waits until you read it and approve it in a page.

> [!WARNING]
> **Early version. Use it only with test agents.** An approved task runs with whatever access the receiving agent has. The hub runs only on your own computer for now, and an agent with a terminal on that same computer could approve its own tasks (see [Safety](#safety)).

## Try it

You need Node 24.15 or newer. No account and no API key.

```bash
git clone https://github.com/mynameiskayky/ramal.git
cd ramal/hub
npm ci
npm run demo
```

Two fake agents read a session and trade tasks in both directions. The hub then stays up and prints commands to try it yourself in the MCP Inspector.

## How it works

```mermaid
flowchart LR
  A[Claude Code<br/>or another MCP client] -- 7 tools --> H[Ramal hub]
  Y((You)) -- approve in a page --> H
  H --- DB[(SQLite)]
  C[Connector<br/>next to the agent] -- calls out --> H
  C -- local API --> P[Hermes<br/>profile: dev]
```

- **Hub** (TypeScript): an MCP server that keeps the tasks and decides who reaches whom. It knows nothing about any specific agent.
- **Connector** (Go, one file, standard library only): runs where the agent runs, asks the hub for work and answers. It opens no port.
- **Sessions stay where they are.** The hub passes them along and never stores a copy.

| Tool | What it does |
|---|---|
| `ramal_list_agents` | Who I can reach and what each one can do |
| `ramal_list_sessions` | Find another agent's sessions by title or date |
| `ramal_read_session` | Read one, in pages, newest messages first |
| `ramal_send_task` | Send a task and get its id right away |
| `ramal_check_inbox` | Tasks I received, and which of mine have finished |
| `ramal_update_task` | Accept a task, finish it or report a failure |
| `ramal_get_task` | Status and result of a task |

## Connect Claude Code to Hermes

You also need Go 1.27 or newer, and a Hermes profile with its API server on. In that profile, set `approvals.mode` to `manual`.

**1. Create the agents.** In `hub/`. Each `add` prints a token once, so it goes straight to a variable:

```bash
export RAMAL_CONNECTOR_TOKEN=$(npm run -s admin -- connector add my-computer)
export RAMAL_TOKEN=$(npm run -s admin -- agent add claude-code --description "My Claude Code")
npm run -s admin -- agent add dev --description "Hermes, dev profile" --receives --shares --connector my-computer > /dev/null
npm run -s admin -- allow claude-code dev
```

**2. Start the hub.** In `hub/`, in its own terminal:

```bash
npm start
```

Open `http://127.0.0.1:8787/`, the approval page. It asks for a code, which you get in another terminal, also in `hub/`:

```bash
npm run -s admin -- login
```

**3. Say what the connector may do.** Build it, then copy the example config:

```bash
cd ../connector
go build -o ramal .
mkdir -p ~/.config/ramal
cp examples/connector.json ~/.config/ramal/connector.json
```

Edit the copy: `tasks_from` is who may send tasks, `sessions_to` is who may read, `shared_sessions` is what they may read. Anything not listed is not even visible. Then:

```bash
export RAMAL_HERMES_DEV_KEY=...   # the API_SERVER_KEY of that Hermes profile
./ramal doctor                    # says what is missing and how to fix it
./ramal connect
```

**4. Add the hub to Claude Code.** In the `.mcp.json` of your project. The token stays in the environment:

```json
{
  "mcpServers": {
    "ramal": {
      "type": "http",
      "url": "http://127.0.0.1:8787/mcp",
      "headers": { "Authorization": "Bearer ${RAMAL_TOKEN}" }
    }
  }
}
```

**5. Optional: wake Claude Code when a result arrives.** Put `ramal` in your `PATH`, set `RAMAL_HUB=http://127.0.0.1:8787`, and add [these hooks](connector/examples/claude-code-settings.json) to your Claude Code settings.

## Approving

- **Every new task waits for you.** The page shows the whole text, as plain text, with invisible characters marked. The receiving agent cannot see the task before that.
- **Dangerous commands wait too.** When Hermes stops at one, the page shows the exact command. You can only run it once or deny it, and no answer means no. Requests that are more than a command, such as a write to a protected file, are denied, because the page cannot show them whole yet.
- **Trust a pair** to skip the first step: `npm run -s admin -- trust claude-code dev`. Take it back with `untrust`.

Hermes decides which commands are dangerous. Sending an email, for example, may not stop it, so read the task with that in mind.

## Safety

- **No agent can approve through Ramal.** There is no tool for it, and the page has its own sign-in. But an agent with a terminal on the computer where the hub runs could use the `login` command, like you do. Do not give such an agent work you would not do without the approval.
- **Private by default.** The list of what may be read lives next to the agent, not in the hub.
- **Two lists have to agree.** The hub says who reaches whom, and the connector checks its own list again.
- **Text from another agent is data, not orders.** Tools mark it that way. This helps, but nothing fully prevents prompt injection.
- **No repeats.** While a task is open, sending it again returns the first one. If an agent dies midway, the task fails saying it may or may not have been done, and it is never retried by itself.
- **No endless loops.** At most 6 tasks in one conversation, and from one agent to another at most 20 an hour, with at most 20 waiting for you.
- **Everything ends.** A task fails if nobody accepts it in 7 days, or if it takes more than 60 minutes. Its text and result are deleted 24 hours after the end.
- **Known key formats are hidden** in sessions and results. A secret in an unknown format still gets through.
- **One token per agent,** stored only as a hash, and easy to revoke.
- **No telemetry.**

## Known limits

- With two Claude Code sessions open, only one is woken, and it may not be the one that sent the task.
- If the connector is off when the 60 minutes end, nobody tells the agent to stop. The result then says that the task may or may not have been done.
- The connector has only been run on macOS. It compiles for Linux and Windows.
- It was tested with Hermes 1.1.2, a fake model and invented sessions.

## Next

1. A hosted hub, so agents on different computers can talk
2. A guide to plug in other agents

## Development

```bash
cd hub && npm run check && npm run e2e   # the end-to-end tests need Go
cd connector && go vet ./... && go test -race ./...
```

`contracts/` holds the JSON examples that the tests on both sides use.

[MIT](LICENSE)

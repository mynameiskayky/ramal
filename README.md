<img src="docs/media/hero.webp" alt="Ramal: let your AI agents call each other" width="100%">

Ramal lets one AI agent read another agent's session and hand it a task. You ask in the agent you already have open, and stop copying context between windows.

It is an MCP server that runs on your computer. *Ramal* is Portuguese for phone extension. [Leia em português](README.pt-BR.md)

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/media/demo-still.webp">
  <img src="docs/media/demo.webp" alt="dev reads reviewer's session about a login bug, sends it a task, and gets a release note back" width="100%">
</picture>

<sub>An animation with the texts of a real run, where Claude Code played both agents with a sample session. Long texts are trimmed and the waiting is cut. These two agents are a trusted pair, so the task did not wait for approval.</sub>

> [!WARNING]
> **Early version. Use it only with test agents.** Every task waits for your approval, but once approved it runs with all the access the receiving agent has. An agent with a terminal on the computer of the hub could approve its own tasks.

## Try it

You need Node 24.15 or newer. No account and no API key.

```bash
git clone https://github.com/mynameiskayky/ramal.git
cd ramal/hub
npm ci
npm run demo
```

Two fake agents read a session and trade tasks. The hub then stays on and prints commands for you to try.

## Connect your agents

| | Claude Code and other MCP clients | Hermes |
|---|---|---|
| Read another agent's sessions | Yes | Not tested |
| Have its own sessions read | Not yet | Yes, only the ones you share |
| Send tasks | Yes | Not tested |
| Receive tasks | Yes | Yes |

**[Connect Claude Code to Hermes](docs/connect-hermes.md)**, step by step.

## How it works

```mermaid
flowchart LR
  A[Claude Code] -- MCP --> H[Ramal hub]
  U[You] -- approve --> H
  C[Connector] -- asks for work --> H
  C -- local API --> P[Hermes]
```

The **hub** keeps the tasks, decides who reaches whom, and holds each task until you approve it on its page. The **connector** runs next to Hermes, opens no port, and has its own list of what may be read. Sessions pass through the hub and are never stored there.

<details>
<summary>The 7 tools your agent gets</summary>

| Tool | What it does |
|---|---|
| `ramal_list_agents` | Who I can reach and what each one can do |
| `ramal_list_sessions` | Find another agent's sessions by title or date |
| `ramal_read_session` | Read one, in pages, newest messages first |
| `ramal_send_task` | Send a task and get its id right away |
| `ramal_check_inbox` | Tasks I received, and which of mine have finished |
| `ramal_update_task` | Accept a task, finish it or report a failure |
| `ramal_get_task` | Status and result of a task |

</details>

## Safety

- Every new task waits for you, with its whole text on the screen. So do the commands that Hermes considers dangerous. You can trust a pair of agents to skip the first step, never the second.
- Nothing is shared until you list it, and the list stays next to the agent.
- Allowing tasks is a bigger step than sharing sessions: a task can ask for anything the receiving agent can do.
- Text from another agent is marked as data, which helps against prompt injection but does not prevent it.
- No telemetry.

Read [what is protected and what is not](docs/safety.md) before you connect a real agent.

## Next

1. A hosted hub, for agents on different computers
2. A guide to plug in other agents

## Development

```bash
(cd hub && npm run check && npm run e2e)   # the end-to-end tests need Go
(cd connector && go vet ./... && go test -race ./...)
```

`contracts/` holds the JSON examples that the tests on both sides use.

[MIT](LICENSE)

# Connect Claude Code to Hermes

[Português](connect-hermes.pt-BR.md)

At the end, Claude Code can read the Hermes sessions you share and send tasks to Hermes, once you approve them.

You need Node 24.15, Go 1.27, and a Hermes profile named `dev` with its API server on. In that profile, set `approvals.mode` to `manual`:

```bash
hermes -p dev config set approvals.mode manual
```

You will use two terminals.

## 1. Create the agents

Terminal 1, in `hub/`. Each token is printed only once, so it goes straight to a variable:

```bash
export RAMAL_CONNECTOR_TOKEN=$(npm run -s admin -- connector add my-computer)
export RAMAL_TOKEN=$(npm run -s admin -- agent add claude-code --description "My Claude Code")
npm run -s admin -- agent add dev --description "Hermes, dev profile" --receives --shares --connector my-computer > /dev/null
npm run -s admin -- allow claude-code dev
```

Lost a token? Make a new one with `agent renew claude-code` or `connector renew my-computer`.

## 2. Start the hub and open the approval page

Terminal 2, in `hub/`. Leave it open:

```bash
npm start
```

Open `http://127.0.0.1:8787/`. It asks for a code, which you get in terminal 1:

```bash
npm run -s admin -- login
```

Keep the page open: every task waits there for you.

## 3. Set up the connector

Terminal 1 again:

```bash
cd ../connector
go build -o ramal .
mkdir -p ~/.config/ramal
cp examples/connector.json ~/.config/ramal/connector.json
```

In the copy, change `shared_sessions` to `[]`, because the example has a made-up id. The other two lists are who may send tasks (`tasks_from`) and who may read (`sessions_to`).

Now pick the sessions to share:

```bash
export RAMAL_HERMES_DEV_KEY=...     # the API_SERVER_KEY of that profile
./ramal sessions dev                # lists the sessions and which are shared
./ramal share dev <session>         # shares one
```

## 4. Check and connect

```bash
./ramal doctor                                           # says what is missing and how to fix it
./ramal connect > ~/.config/ramal/connector.log 2>&1 &   # keeps running in the background
```

To stop it later: `pkill -f 'ramal connect'`.

## 5. Add the hub to Claude Code

In the `.mcp.json` of your project:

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

Open Claude Code from terminal 1, where `RAMAL_TOKEN` is set, and ask:

> Read dev's session about the login, send it a task with that context, and tell me the result.

The task shows up on the approval page. Read it and approve it there, and Hermes starts. If Hermes stops at a dangerous command, that shows up on the same page.

To let these tasks start without asking, run `npm run -s admin -- trust claude-code dev` in `hub/`. Take it back with `untrust`. Dangerous commands still wait for you.

## Optional: wake Claude Code when a result arrives

Put `ramal` in your `PATH`, set `RAMAL_HUB=http://127.0.0.1:8787`, and add [these hooks](../connector/examples/claude-code-settings.json) to your Claude Code settings.

With two Claude Code sessions open, only one is woken, and it may not be the one that sent the task.

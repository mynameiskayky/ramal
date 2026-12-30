# What is protected and what is not

[Português](safety.pt-BR.md)

## Protected

- **Private by default.** The list of what may be read lives next to the agent, not in the hub.
- **Two lists have to agree.** The hub says who reaches whom, and the connector checks its own list again.
- **No repeats.** While a task is open, sending it again returns the first one. If Hermes stops midway, the task fails saying it may or may not have been done, and is never retried by itself.
- **One token per agent,** stored only as a hash. `agent revoke` turns it off.
- **Only this computer.** The hub listens on `127.0.0.1` and the connector opens no port.
- **No telemetry.**

## Not protected yet

- **A task has all the access of the agent that receives it.** `shared_sessions` limits what can be read with `ramal_read_session`. It does not stop a task that asks the agent to look at its own sessions.
- **Prompt injection.** Text from another agent is marked as data. This helps, but nothing fully prevents it.
- **Loops.** One conversation stops at 6 tasks, but only if the agents use `reply_to`. A task without it starts a new conversation.
- **Abandoned tasks.** If an MCP client such as Claude Code accepts a task and closes, the task stays open.
- **Secrets.** The connector hides known key formats in Hermes sessions and results. Unknown formats get through, and so does anything written by an MCP client.
- **Stored text.** The hub keeps the text and result of finished tasks in its SQLite file.

## Tested with

Hermes 1.1.2, a fake model and invented sessions, on macOS. The connector also compiles for Linux and Windows, but has not been run there.

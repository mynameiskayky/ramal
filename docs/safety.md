# What is protected and what is not

[Português](safety.pt-BR.md)

## Protected

- **Every new task waits for you.** The approval page shows the whole text, as plain text, with invisible characters marked. The receiving agent cannot see the task before that. You can trust a pair of agents to skip this step.
- **Dangerous commands wait too,** even in a trusted pair. When Hermes stops at one, the page shows the exact command. You can only run it once or deny it, and no answer means no. Requests that are more than a command, such as a write to a protected file, are denied, because the page cannot show them whole yet.
- **No tool approves anything.** The page has its own sign-in, and agent tokens do not open it.
- **Private by default.** The list of what may be read lives next to the agent, not in the hub.
- **Two lists have to agree.** The hub says who reaches whom, and the connector checks its own list again.
- **No repeats.** While a task is open, sending it again returns the first one. If Hermes stops midway, the task fails saying it may or may not have been done, and is never retried by itself.
- **Limits.** From one agent to another, at most 20 tasks an hour and 20 waiting for you. A conversation stops at 6 tasks.
- **Everything ends.** A task fails if nobody accepts it in 7 days, or if it takes more than 60 minutes. Its text and result are deleted 24 hours after the end.
- **One token per agent,** stored only as a hash. `agent revoke` turns it off.
- **Only this computer.** The hub listens on `127.0.0.1` and the connector opens no port.
- **No telemetry.**

## Not protected yet

- **An agent with a terminal on the computer of the hub.** It could sign in to the approval page with the `login` command, like you do. Do not give such an agent work you would not do without the approval.
- **What counts as dangerous.** Hermes decides that. Sending an email, for example, may not stop it, so read the task with that in mind.
- **An approved task has all the access of the agent that receives it.** `shared_sessions` limits what can be read with `ramal_read_session`. It does not stop a task that asks the agent to look at its own sessions.
- **Prompt injection.** Text from another agent is marked as data. This helps, but nothing fully prevents it.
- **Loops in a trusted pair.** The limit of 6 tasks only counts when the agents use `reply_to`. Without it, two agents that trust each other can go on, slowed down to 20 tasks an hour each way.
- **Abandoned tasks.** If an MCP client such as Claude Code accepts a task and closes, you only hear about it when the 60 minutes end.
- **Stopping the agent.** At 60 minutes the connector tells Hermes to stop. If the connector is off, nobody does. An MCP client is never told to stop.
- **Secrets.** The connector hides known key formats in Hermes sessions and results. Unknown formats get through, and so does anything written by an MCP client.

## Tested with

Hermes 1.1.2, a fake model and invented sessions, on macOS. The connector also compiles for Linux and Windows, but has not been run there.

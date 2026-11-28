# Kitman MCP Server

Local delegated setup:

1. Run `kitman login`.
2. Run `kitman mcp setup --name OpenCode` to create or reuse the human-scoped DelegatedToolCredential and approved capability grants.
3. Configure the MCP client command as `kitman mcp`.

`kitman mcp` is non-interactive. Missing or malformed DelegatedToolCredentials fail before stdio startup. Runtime diagnostics go to stderr so stdout remains reserved for MCP JSON-RPC messages.

The MCP surface is Code Mode only:

- `execute` runs JavaScript with a host-side `kitman` operation proxy. The sandbox receives descriptors and the proxy, not private keys, bearer tokens, raw auth-store contents, or process environment by default.
- `skills` returns on-demand guidance such as `skills({ name: "execute" })` and `skills({ name: "scope-tasks" })`.
- `resume` resumes paused approval or elicitation flows when enabled for the MCP session.
- `wait_run` waits on a Run as `kitman run wait` does, outside `execute`'s 60-second limit: one call returns once the Run has an open Question or settles (`until: "finished"` ignores Questions), or after `timeoutSeconds`. It reports MCP progress while it waits.

Inside `execute`, use `kitman.search(...)` and `await kitman.describe.operation(...)` to discover public Kitman operation descriptors. Search results stay compact: each has a `path` and its `inputTypeScript`. `describe.operation({ path })` returns the descriptor itself, not an envelope, with the input schema and TypeScript shapes; pass `full: true` for the output JSON Schema too. Operation calls return `{ ok, data/error }` envelopes.

Hosted MCP HTTP fallback:

- `/v1/mcp` supports MCP Streamable HTTP for hosted clients.
- Clients send Code Mode tool calls over Streamable HTTP. Resource reads and resource subscriptions are not exposed.

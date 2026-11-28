# 0012: Use Human-Scoped Delegated Tool Credentials For Dynamic Workspace Resolution

## Status

Accepted.

## Context

Kitman MCP sessions need to work across multiple Workspaces and Projects without requiring users to choose an active Workspace when registering a local MCP server. The previous MCP setup model created delegated credentials under one Workspace, which made local agent sessions depend on a global active Workspace and broke down for users working in multiple Workspaces or at the root of monorepos where several Projects share one repository.

## Decision

Model local delegated MCP credentials as human-scoped `DelegatedToolCredentials`, not Workspace-owned `AgentIdentity` records. Autonomous agents remain Workspace-owned `AgentIdentity` principals, while delegated tools act as the human across every Workspace and Project the human can access and preserve attribution as the tool acting for the human.

Extend `kitman_resolve_project_context` into the authoritative Workspace and Project resolver. Local MCP extracts non-secret Git remote identity and repository-relative CWD information, then the API resolves explicit Project IDs, RepoBinding matches, and access rules. Project RepoBindings remain Project-scoped and gain an optional repository-relative `pathPrefix` so monorepo Projects can share the same remote and resolve by longest matching subpath.

When the CWD is a monorepo root and multiple Project RepoBindings match, MCP treats the result as a repo-scoped Project set for read tools and live updates. Mutations still require a single explicit or subpath-resolved Project. The MCP live bridge starts with the CWD-resolved Project set and lazily adds Project subscriptions as later tool calls resolve additional Projects; it does not subscribe to all Workspaces by default.

## Consequences

- `kitman mcp setup` no longer requires selecting a Workspace or Project.
- Global user active Workspace must not be used as an MCP default because it breaks simultaneous sessions.
- Missing or ambiguous Project context is a setup/UX problem: TUI and CLI should offer one-confirm Project RepoBinding setup from the detected Git remote rather than letting MCP silently create bindings.
- Existing workspace-scoped delegated MCP setup code and tests should be replaced rather than maintained as a parallel model.

# 0007: Use Kitman-Owned Agent Session UI with Normalized Harness Events

## Status

Accepted

## Context

Milestone 6 initially treated local Agent supervision as multiple embedded PTY panes. The first TUI slice proved that raw terminal output could be sanitized enough for smoke tests, but full-screen coding harness TUIs still behave like terminal applications: they emit ANSI, OSC, DCS, alternate-screen, cursor movement, and split escape sequences, and they compete with Kitman for keyboard ownership. Keeping a PTY compatibility layer would make Kitman responsible for terminal emulation complexity without improving the product boundary.

The Beads and Mux source inspection points at a better product boundary:

- Beads core is an issue/workflow system. `bd setup opencode` writes managed `AGENTS.md` guidance for OpenCode, while `bd setup mux` writes `AGENTS.md`, optional `.mux/AGENTS.md`, and Mux hook files. Beads does not implement the running session tabs itself.
- Mux is the session/workspace UI. It owns the sidebar/workspace list, status indicators, transcript store, keyboard workspace switching, and ACP bridge. Its ACP adapter maps protocol/session updates into Mux workspaces instead of embedding third-party terminal UIs.
- Mux documents ACP as its editor bridge: ACP provides session management, tool delegation, and streaming over a stdio bridge.

Relevant source notes:

- Beads recipes: `https://github.com/gastownhall/beads/blob/main/internal/recipes/recipes.go`
- Beads Mux setup: `https://github.com/gastownhall/beads/blob/main/cmd/bd/setup/mux.go`
- Beads OpenCode setup: `https://github.com/gastownhall/beads/blob/main/cmd/bd/setup/opencode.go`
- Mux overview: `https://github.com/coder/mux/blob/main/README.md`
- Mux ACP docs: `https://github.com/coder/mux/blob/main/docs/integrations/acp.mdx`
- Mux ACP adapter/session manager: `https://github.com/coder/mux/blob/main/src/node/acp/agent.ts`
- Mux stream translation: `https://github.com/coder/mux/blob/main/src/node/acp/streamTranslator.ts`

## Decision

Kitman owns the Agent session UI. The primary UI model is a top-level Agents view, not nested full-screen harness panes under Tasks.

Agent harness integrations must target a Kitman-owned contract:

- `AgentHarness` starts, attaches to, sends input to, cancels, and stops an Agent run.
- `AgentRun` represents one running or historical execution bound to a Task and Kitman Session.
- `AgentEvent` is the normalized stream the TUI renders.
- `AgentInput` is the normalized command/input stream the TUI sends.

ACP is the preferred programmatic adapter shape where a harness supports it or can be wrapped with it. ACP is a transport/protocol adapter, not the UI contract. The UI consumes `AgentEvent`s, never ACP frames directly.

Harnesses that only expose a full-screen terminal UI are out of scope until they provide a programmatic protocol, a stable machine-readable mode, or a small adapter can be written without terminal emulation.

## Consequences

- Kitman can support multiple running Agent sessions with stable Task-to-session and session-to-Task navigation without giving each harness full keyboard ownership of the whole terminal.
- Task state, Session metadata, ContextPacks, Memory proposals, and handoffs remain Kitman concepts even when the harness transport is ACP.
- The first production adapter should be OpenCode-oriented only if it can run through a programmatic interface. Claude Code, Codex, Pi, and custom profiles remain covered at contract/config level until explicitly verified with those harnesses.
- The TUI should render normalized events such as user messages, assistant chunks, tool calls, questions, plans, status changes, errors, and lifecycle events.
- The harness boundary must not expose secrets, raw prompts, source code, or raw transcripts by default.
- Future remote Agents and the internal live channel (Effect RPC, ADR-0052) can emit the same `AgentEvent` shape.

## Not Doing

- Do not make ACP the public Kitman UI model.
- Do not embed third-party full-screen TUIs.
- Do not keep a PTY fallback layer.
- Do not require Claude Code, Codex, or Pi e2e launches as part of normal TUI verification.
- Do not let harness events bypass Kitman authorization, Session attribution, or Task status rules.

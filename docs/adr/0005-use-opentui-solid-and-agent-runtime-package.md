# 0005: Use OpenTUI Solid and an Effect Agent Runtime Package

## Status

Accepted

## Context

Milestone 6 needs a terminal-native operator console that combines Kitman work management, context/memory workflows, and supervised local Agent execution. The earlier roadmap called this a basic TUI, but the intended product shape is closer to a work-aware, agent-aware terminal console inspired by Herdr.

OpenTUI provides a Bun-native terminal UI framework with official Solid bindings. Herdr provides useful product inspiration for panes, agent awareness, and orchestration, but it is AGPL-licensed, Rust-first, and includes a broader persistent multiplexer/server architecture than Kitman should absorb in M6.

## Decision

Use OpenTUI with Solid bindings for the Milestone 6 TUI, and introduce `packages/agent-runtime` as an Effect-native package for local Agent launch profiles, PTY pane lifecycle, status hooks, and cleanup.

The CLI owns the OpenTUI Solid app under `apps/cli/src/tui/*`. The reusable local runtime logic lives outside UI components in `packages/agent-runtime` so a future headless Agent daemon can reuse the orchestration boundary without depending on the interactive TUI.

Herdr remains inspiration only. M6 does not depend on, vendor, or copy Herdr. Full live PTY panes are a hard Phase 0 feasibility gate; if OpenTUI plus the selected PTY adapter cannot prove multiple interactive panes with input, focus, resize, and cleanup, Milestone 6 must stop and be re-scoped.

## Consequences

- The TUI follows official OpenTUI Solid setup instead of inventing a Vue binding or using an undocumented framework path.
- The runtime boundary keeps process supervision, profile validation, status hooks, and resource cleanup testable without terminal UI rendering.
- Effect remains the default internal async/service model for new Kitman packages.
- M6 deliberately avoids detach/reattach persistence, local socket APIs, headless runner protocols, and cloud runtime registries.
- PTY support is the highest-risk dependency and must be validated before product UI work proceeds.

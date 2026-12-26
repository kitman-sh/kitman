# Kitman

Kitman is where a software team of people and coding agents keeps its work. People write Tasks; moving one to **Ready for agents** starts a Loop, such as Build, Research or Review, that runs an agent (Claude Code, Codex or Pi) on a Runner on your own machine and delivers a ChangeRequest to GitHub or GitLab. Kits package the skills, instructions and checks those agents work with, and Memory keeps what they learn once a person approves it.

The hosted service is at [kitman.sh](https://kitman.sh). Start with [Your first fetch](apps/web/content/docs/start/first-fetch.md), then [Handing Work to Agents](apps/web/content/docs/handing-work-to-agents.md).

## Run it yourself

```bash
docker compose up -d --build
```

starts Postgres, the API at `http://localhost:3002` and the web at `http://localhost:3010` for development. Sign-in needs a GitHub OAuth App or a GitLab OAuth application of your own: register one as [Sign-in and one-click forges](docs/operations/forge-apps.md) describes and set its variables (listed in [`.env.example`](.env.example)) on the `api` service.

## Repository

| Path | What it holds |
| --- | --- |
| `apps/api`, `apps/worker` | The API and the background worker |
| `apps/web` | The Nuxt web app, and the user guides in `content/docs` |
| `apps/cli`, `apps/mcp` | The `kitman` CLI and TUI, and the MCP server for coding agents |
| `apps/desktop` | The desktop app (Rust) |
| `packages/*` | The domain, application, database and agent-runtime packages, and the public SDK |
| `kits/*` | The official Kits |
| `docs/adr` | Architecture decisions |

[CONTEXT-MAP.md](CONTEXT-MAP.md) maps source areas to the glossary and the decisions behind them.

## Develop

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [development guide](docs/agents/development.md).

Except in CI, a Kitman Step or a sandboxed check, `bun install` verifies a source checkout of Effect at `.repos/effect` against the revision pinned in `scripts/prepare-effect.sh`, for people and agents reading Effect's source. It fetches over public HTTPS once; reruns are offline. If the first fetch is interrupted, remove only the incomplete `.repos/effect` and rerun `bun install`. Local changes in that checkout are never discarded: prepare fails until you keep or remove them.

For a standalone Nuxt dev server against a local API, keep the browser on the web origin and let Nuxt proxy `/v1` server-side:

```bash
NUXT_PUBLIC_KITMAN_API_BASE_URL=http://localhost:3010 \
NUXT_KITMAN_API_PROXY_TARGET=http://localhost:3002 \
NUXT_PUBLIC_KITMAN_LIVE_ENABLED=false \
bun --filter @kitman/web dev --host 127.0.0.1 --port 3010
```

## License

Kitman is source-available under the [O'Saasy License](LICENSE.md): you may use, modify, self-host and redistribute it, commercially too, but not offer it to others as a hosted service that competes with Kitman's own. Security issues go through [SECURITY.md](SECURITY.md).

<p align="center">
  <a href="https://kitman.sh">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="logos/kitman-logo-white.svg">
      <img alt="Kitman" src="logos/kitman-logo.svg" width="300">
    </picture>
  </a>
</p>

<p align="center"><b>Throw it a task. It fetches a pull request.</b></p>

<p align="center">
  <a href="https://kitman.sh/docs/start/first-fetch">Your first fetch</a> ·
  <a href="https://kitman.sh/docs">Docs</a> ·
  <a href="https://kitman.sh/kits">Kits</a> ·
  <a href="https://kitman.sh/changelog">Changelog</a>
</p>

<a href="https://kitman.sh/film"><img alt="Kitman, a golden mountain dog, sits by its kennel with a pull request: Add SSO to the admin app. Built, tested, reviewed, ready to merge." src="logos/kitman-fetches.png"></a>

People write Tasks. Agents do them. Move a Task to **Ready for agents** and a Loop starts: it hands the work to Claude Code, Codex or Pi on your own machine, has it checked and reviewed, and opens a pull request on GitHub or a merge request on GitLab.

- **It works on your machine.** Literally. Your checkout, your logins.
- **It asks when the call is yours.** With options, its pick, and why.
- **It knows its tricks.** Build, Plan, Research, Review, Firewatch and [the rest](https://kitman.sh/docs/loops).
- **You can teach it more.** A Loop is [plain TypeScript](https://kitman.sh/docs/teach/first-loop).

Sign in at [kitman.sh/app](https://kitman.sh/app), or [host it yourself](https://kitman.sh/docs/run/self-hosting).

## Run it from source

```bash
docker compose up -d --build
```

starts Postgres, the API at `http://localhost:3002` and the web at `http://localhost:3010` for development. Sign-in needs a GitHub OAuth App or a GitLab OAuth application of your own: register one as [Sign-in and one-click forges](docs/operations/forge-apps.md) describes and set its variables (listed in [`.env.example`](.env.example)) on the `api` service.

## Repository

| Path                      | What it holds                                                                    |
| ------------------------- | -------------------------------------------------------------------------------- |
| `apps/api`, `apps/worker` | The API and the background worker                                                |
| `apps/web`                | The Nuxt web app, and the user guides in `content/docs`                          |
| `apps/site`               | The public site at kitman.sh: the front page, the docs and the rest              |
| `apps/cli`, `apps/mcp`    | The `kitman` CLI and TUI, and the MCP server for coding agents                   |
| `apps/desktop`            | The desktop app (Rust)                                                           |
| `packages/brand`          | The colours, the typefaces, the logo and the dog                                 |
| `packages/*`              | The domain, application, database and agent-runtime packages, and the public SDK |
| `kits/*`                  | The official Kits                                                                |
| `docs/adr`                | Architecture decisions                                                           |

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

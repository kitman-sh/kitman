# 0001: Use OAuth Authorization Code with PKCE for Human CLI Login

## Status

Accepted

## Context

Kitman needs `kitman login` to authenticate a human operator from a terminal-first CLI. The CLI must call Kitman Cloud through the SDK, avoid storing canonical work state locally, and avoid introducing a web dashboard in MVP.

Several options were considered:

- Terminal email/password login through Better Auth.
- A Better Auth browser session cookie handoff to the CLI.
- Better Auth Agent Auth for CLI access.
- A first-party OAuth Authorization Code flow with PKCE and loopback redirect, similar to OpenAI Codex-style CLI login.

The CLI represents a human using a first-party tool. Agent Auth is reserved for delegated local tools, MCP, and autonomous AgentIdentities, where capability grants and approval flows are product concepts.

## Decision

Human `kitman login` will use OAuth Authorization Code with PKCE through a first-party public CLI client.

The CLI will:

- start a loopback callback server bound to `127.0.0.1` on an ephemeral port;
- generate `state`, `code_verifier`, and `code_challenge`;
- open the browser to Kitman Cloud's authorization endpoint;
- authenticate the human through configured Better Auth GitHub OAuth, including local development;
- receive the authorization code on the loopback callback;
- validate `state`;
- exchange the code and verifier for OAuth access and refresh tokens;
- store per-API credentials in user-level auth storage, never in repo `.kitman/` files.

Kitman Cloud will use Better Auth's OAuth Provider support where practical. The CLI is a public first-party client, so PKCE is mandatory and no client secret is used. OAuth scopes for Milestone 2 are `openid profile email offline_access kitman:cli`.

The CLI's client is the only OAuth client. Each API boot writes it, and nobody registers, reads or changes one: a token is its person's login to everything they can reach, so another client would hold as much as the CLI does. The API takes a token only when it was issued to that client with the scope `kitman:cli`, and the consent page refuses to ask for any other. Letting other applications in needs a decision of its own, with scopes that limit what they reach.

Better Auth mounts every route of every plugin it runs. Kitman serves the ones named in [`auth-routes.ts`](../../apps/api/src/auth/auth-routes.ts) and answers 404 for the rest, because Kitman's own rules, such as [who sees a private Team](0076-let-the-workspace-or-a-team-own-work-context-and-keep-private-work-to-its-members.md), do not hold there.

Minimal auth-only browser pages are allowed for sign-in and consent. They must not become a dashboard or product UI.

## Consequences

- `kitman login` matches the industry-standard native-app OAuth pattern used by AI CLIs.
- CLI commands authenticate as `human`; Agent Auth remains reserved for MCP, delegated agent, and autonomous agent access.
- API route guards must validate OAuth access tokens and resolve them into the same ActorContext used by other protected routes.
- CLI credential storage must support refresh, per-API credential isolation, logout, and token revocation where supported.
- Implementing login requires a small auth web surface, but only for OAuth sign-in and consent.
- Local development must dogfood the same browser OAuth path. A local-only email/password fallback is intentionally not part of the CLI login surface.

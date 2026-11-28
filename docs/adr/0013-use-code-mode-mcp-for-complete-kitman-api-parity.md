# 0013: Use Code Mode MCP For Complete Kitman API Parity

## Status

Accepted.

## Context

The original MCP direction optimized for a small, hand-picked workflow tool surface. That saved model context, but it created the wrong product invariant: a user could do something through the CLI or public API and still be unable to do it through MCP. That makes MCP a second-class integration surface and forces agents back to shell commands or raw HTTP whenever Kitman's workflow grows beyond the curated tools.

Cloudflare's Code Mode pattern separates context cost from capability surface. The agent sees a tiny MCP surface, writes JavaScript against typed operations, and the host executes that code in a sandbox while credentials, authorization, and API calls stay outside model context.

## Decision

Refactor Kitman MCP to default to a Code Mode server that exposes complete public Kitman SDK/API parity through a typed `kitman` operation surface. MCP must not impose a smaller domain allowlist than the CLI or public API. The authenticated Actor's normal Kitman permissions, route/service authorization, capability grants where applicable, audit rules, and Project privacy rules decide what succeeds.

For the first implementation, Code Mode execution is local/client-side through `secure-exec`. Hosted server-side Code Mode is a later decision because it requires a hosted sandbox policy and operational controls. The sandbox receives typed operation proxies and safe descriptors, not AgentCredential private keys, bearer tokens, raw environment variables, database access, or internal service handles.

## Consequences

- The previous named-tool subset principle is superseded for product capability. The MCP context footprint should stay compact because of Code Mode, not because Kitman hides platform operations from MCP.
- `@kitman-sh/sdk` or generated SDK operation descriptors become the MCP contract source. Parity tests must fail when a public SDK/API operation is not reachable from Code Mode without an explicit deprecation or non-public classification.
- Named MCP workflow tools are removed from the MCP surface; Code Mode is the only MCP interaction model.
- Agent Auth should be used to establish Actor attribution and API access, not to maintain a hand-written capability for every Kitman operation.
- This does not authorize raw database access, internal-only service methods, secret exposure, source-code upload, or bypassing route/service authorization. Code Mode exposes public Kitman platform capability, not privileged internals.

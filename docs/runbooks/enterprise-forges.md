# Enterprise forges

Kitman supports GitHub.com, GitLab.com, GitHub Enterprise Server, and self-managed GitLab through one canonical ForgeConnection contract.

## Setup

Use a GitHub App or a GitLab personal, group, or project access token. Every provider call uses `https` with verified TLS and reaches only a public address; its redirects, at most 5, are checked the same way, and a response over 10 MiB fails. When a self-managed host has only a private address, an operator names it in the API's `KITMAN_FORGE_PRIVATE_HOSTS`, a comma-separated list of host names. When the host does not use a public CA, set `customCaRef` to an API environment variable starting `KITMAN_FORGE_CA_` that holds the PEM CA bundle. The API resolves that reference only when opening the provider connection; any other or missing reference fails closed. CA contents and provider credentials are write-only and must never appear in API responses, logs, evidence, or task threads.

GitHub.com and GitLab.com can also connect in one click when the deployment registers its own GitHub App and GitLab OAuth application; see [Sign-in and one-click forges](../operations/forge-apps.md). GitHub Enterprise Server keeps the administrator-owned App path.

### Self-managed GitLab token

Under **Settings → Forges**, choose GitLab with a personal access token and enter the instance's host. **Create the token on GitLab** opens that instance's `/-/user_settings/personal_access_tokens` page with the name `Kitman` and the `api` scope filled in. Create the token there and paste it into the connection. `api` covers everything Kitman does with the token, webhooks included. A group or project access token with the `api` scope works the same way. On GitLab 19.2 or newer the token's user must also be allowed to make personal access tokens, which Kitman [makes for each Runner's transfers](../operations/forge-apps.md#gitlab-oauth-application-sign-in-and-connect-gitlabcom). On an older GitLab, [enter a token for each repository](../operations/forge-apps.md#where-kitman-cannot-make-a-token).

### Webhooks Kitman manages

Nobody chooses or pastes a webhook secret.

- **GitLab:** binding a repository through a connected GitLab connection creates the project webhook `<api>/v1/repo-bindings/<binding id>/gitlab-events`, where `<api>` is the API's public URL (`BETTER_AUTH_URL`). It carries merge request, pipeline and comment (note) Events, not pushes, with SSL verification on and a generated secret that Kitman stores encrypted and checks on every delivery. Unbinding the repository deletes the webhook. If GitLab refuses to create it, the binding is still made, its webhook is recorded as missing with GitLab's reason, and it receives no GitLab Events.
- **GitHub:** Events arrive on the GitHub App's own webhook, so a binding creates none. A connection made with an access token gets no Events: Kitman reads its open ChangeRequests again every 15 minutes.

Run the connection test after setup. A successful probe publishes per-capability `certified` evidence; untested scope-derived capabilities remain `detected`. Bind repositories only after the host, credentials, TLS, and required capabilities are healthy.

## Operating model

- Provider quota evidence is stale after five minutes and stale evidence blocks scheduling.
- Each connection admits at most eight concurrent provider requests.
- Five consecutive failures open the circuit for sixty seconds.
- Provider state is stale after fifteen minutes.
- Dead letters contain only encrypted payload references and expire after seven days.
- Webhook receipts contain no raw payload and expire after ninety days.
- Review bodies, diffs, source, and logs require both Task access and provider-content authorization. Logs are reduced to safe summaries.

## Troubleshooting

Check connection, credential, webhook, repository binding, freshness, quota, dead-letter backlog, and pending association health. Repair the connection or credential first; then retest capabilities and repository discovery. Do not disable TLS verification, name a host in `KITMAN_FORGE_PRIVATE_HOSTS` that does not need it, replay raw provider payloads, or restore legacy Workspace-routed webhook behavior.

Alerts cover degraded connections, stale quota, open circuits, dead-letter backlog, and pending associations. The release SLO requires 99% successful connection probes, webhook admission p95 below 500 ms, and provider-state freshness within fifteen minutes.

# Connect code hosts in one click

- Status: Accepted
- Date: 2026-10-18

## Context

A CodeHostConnection is what lets Kitman open ChangeRequests, observe reviews and checks, and start Loops on code-host Events. Today connecting GitHub means pasting a GitHub App's id, installation id and private key; connecting GitLab means pasting an access token, since the glossary ruled out GitLab OAuth. Either way the person then configures webhooks by hand with a secret they choose. Most people stop there, and Kitman's delivery and review features stay out of reach.

## Decision

- **GitHub.com: install Kitman's GitHub App.** The operator registers one GitHub App for the deployment. Connecting sends the person to its installation page with a signed `state`; the setup callback checks the `state`, exchanges the returned code for a user access token, and accepts the `installation_id` only when that user can see the installation. The connection is created from it. The App's own webhook delivers Events, so there is nothing to configure.
- **GitLab.com: authorize Kitman's GitLab OAuth application.** The operator registers one OAuth application. Connecting is an OAuth authorization with the `api` scope; Kitman stores the tokens encrypted and refreshes them before they expire, replacing both tokens on each refresh, since GitLab rotates the refresh token. A refresh that fails degrades the connection and asks the person to reconnect.
- **People can sign in with GitLab as well as GitHub.**
- **Kitman owns webhooks.** For GitLab, Kitman creates a project webhook with a secret it generates when a repository is bound, and removes it when the binding goes. Nobody enters a webhook secret.
- **Self-managed GitLab and GitHub Enterprise Server keep tokens and administrator-owned Apps.** For self-managed GitLab the web opens the instance's token page with the name and scopes filled in; after the token is pasted, Kitman manages webhooks as above.
- **Choosing a repository binds it.** Repositories chosen together join one Project, because a Project spans repositories and is not a repository's twin: the Project the person picks, or, when the Workspace has none, a new one named after the code-host account or group the repositories share, else after the Workspace, with the name editable in the same step. Each binding takes its default branch from the code host, and the check scripts it declares, read through the connection, are approved as verifications. A Project with no default RepoBinding takes the first one chosen. All of it can be changed later.

## Consequences

- The deployment needs a GitHub App and a GitLab OAuth application configured once; without them the matching one-click option is hidden and the token path remains.
- A GitLab OAuth connection acts as the person who authorized it, as a personal access token does.
- Losing the person who authorized a GitLab connection, or their access, degrades it like any other lost grant.

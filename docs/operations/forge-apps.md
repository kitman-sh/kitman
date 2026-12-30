# Sign-in and one-click forges

A deployment registers its own applications with GitHub and GitLab. Each one
switches on a part of onboarding:

| Registered               | Offers                                                          |
| ------------------------ | --------------------------------------------------------------- |
| GitHub OAuth App         | **Continue with GitHub** on the sign-in page                    |
| GitHub App               | **Connect GitHub** for GitHub.com                               |
| GitLab OAuth application | **Continue with GitLab** and, on GitLab.com, **Connect GitLab** |

One of the two OAuth applications is enough: somebody has to be able to sign in.
The web hides each option whose application is not configured. Without the
GitHub App or the GitLab OAuth application, people connect a forge, GitHub.com
and GitLab.com included, **With an access token**, during onboarding or under
**Settings → Forges**.

| Address                  | GitHub.com                                                                                  | GitLab.com                                |
| ------------------------ | ------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `localhost`, or private  | An access token. A GitHub App connects too, but its Events can't arrive                     | The OAuth application, or an access token |
| Reachable from the forge | The GitHub App: its token is for the repositories chosen, and its Events arrive on a webhook | The OAuth application                     |

Where no Event can arrive, Kitman reads each open ChangeRequest of a GitHub or
GitLab connection again every 15 minutes. A merge made there shows then, one
made through Kitman at once. No Loop starts on an Event.

A GitHub.com access token must be a classic one with the `repo` and `workflow`
scopes, which **Create the token on GitHub** fills in: fine-grained tokens can't
call GitHub's Checks API. It can't publish checks, which takes a GitHub App. It
reaches every repository its owner does, and a Runner gets it as it is to fetch
and push, so an account of its own narrows it.

Below, `<api>` is the API's public URL (`BETTER_AUTH_URL`) and `<web>` the web's
(`KITMAN_WEB_URL`), with its path when the app is not at the root, such as
`https://kitman.example.com/app`. When `<web>` changes, change the `<web>`
addresses below at GitHub and GitLab too. Each group of settings must be set together; the API refuses
to start with only some of a group. A private key pasted into a one-line
environment value may write its newlines as `\n`.

## GitHub OAuth App (sign-in)

Register an OAuth App under GitHub's **Settings → Developer settings → OAuth
Apps** with the authorization callback URL `<api>/v1/auth/callback/github`.

| Kitman setting         | From the OAuth App        |
| ---------------------- | ------------------------- |
| `GITHUB_CLIENT_ID`     | Client ID                 |
| `GITHUB_CLIENT_SECRET` | A generated client secret |

## GitHub App (connect GitHub.com)

Register one GitHub App for the deployment under **Settings → Developer
settings → GitHub Apps**, installable on any account:

- **Callback URL:** `<web>/connect/github`.
- **Request user authorization (OAuth) during installation:** on. Kitman checks
  that the person connecting can see the installation they come back with.
- **Setup URL:** `<web>/connect/github`. GitHub leaves it unused while user
  authorization during installation is on.
- **Webhook:** active, URL `<api>/v1/github-app/events`, with a generated
  secret.
- **Repository permissions:**
  - Actions: read and write, to read the logs of failed jobs and run jobs again;
  - Administration: read-only, to read branch protection;
  - Checks: read and write, to read a pipeline's checks and publish Kitman's own;
  - Commit statuses: read-only, to read the checks that report as statuses;
  - Contents: read and write, to fetch and push code, create and delete
    branches, merge and publish Releases;
  - Issues: read and write, for agents in virtual machines to read and comment on issues and pull requests. Without it
    those agents get no access to GitHub; everything else goes on;
  - Metadata: read-only, which GitHub requires of every App, to find
    repositories and read their branch rules;
  - Pull requests: read and write, to open, update, comment on and review pull
    requests;
  - Workflows: read and write, to push and merge changes to files under
    `.github/workflows/`, only if Kitman may change them. It lets agents change a
    repository's CI, which can read its secrets. Without it, Kitman asks a person
    when GitHub refuses such a push, and keeps the work until they answer. With
    it, Kitman pushes such changes only for a Run whose person answered that
    Question with **Permission granted**.
- **Events:** Check run, Check suite, Pull request, Pull request review,
  Pull request review comment and Release. GitHub sends installation Events without being
  subscribed; uninstalling the App degrades its connection until it is connected
  again.

| Kitman setting              | From the GitHub App                                   |
| --------------------------- | ----------------------------------------------------- |
| `GITHUB_APP_SLUG`           | The name in its public link, `github.com/apps/<slug>` |
| `GITHUB_APP_ID`             | App ID                                                |
| `GITHUB_APP_PRIVATE_KEY`    | A generated private key (PEM)                         |
| `GITHUB_APP_CLIENT_ID`      | Client ID                                             |
| `GITHUB_APP_CLIENT_SECRET`  | A generated client secret                             |
| `GITHUB_APP_WEBHOOK_SECRET` | The webhook secret                                    |

Each connection then uses an installation token, so it needs no personal token
and its webhook belongs to the App.

An App registered before Kitman asked for a permission gets it under its
**Permissions & events**, and each installation once its owner accepts the change
GitHub then emails them about.

## GitLab OAuth application (sign-in and connect GitLab.com)

Register a confidential application under GitLab's **Edit profile →
Applications**, or a group's or the instance's:

- **Redirect URIs**, one per line:
  - `<api>/v1/auth/callback/gitlab`, for sign-in;
  - `<web>/connect/gitlab`, for **Connect GitLab**.
- **Scopes:** `read_user`, for sign-in, and `api`, for **Connect GitLab**.

| Kitman setting         | From the application                                                 |
| ---------------------- | -------------------------------------------------------------------- |
| `GITLAB_CLIENT_ID`     | Application ID                                                       |
| `GITLAB_CLIENT_SECRET` | Secret                                                               |
| `GITLAB_BASE_URL`      | Unset for GitLab.com; a self-managed instance's URL to sign in there |

With `GITLAB_BASE_URL` set, people sign in with that instance, and **Connect
GitLab** is not offered: they connect it with a token. A connection made
through **Connect GitLab** stores its tokens encrypted and refreshes them
before they expire. If a refresh fails, the connection is degraded and the
web offers **Reconnect GitLab**.

On any GitLab of 19.2 or newer, however it was connected, a Runner never gets the connection's own token. Unless a
person [entered one](#where-kitman-cannot-make-a-token), Kitman makes it a
fine-grained personal access token for the one repository, named
`kitman-…`, that may only download code, only push it, or, for
[agents](runner.md#an-agents-access-to-its-forge), only read the project and create work items. All the Runner's work in
that repository shares it until it expires, at the next midnight UTC; Kitman revokes it sooner when the Runner is removed. After
GitLab is disconnected or the Workspace is deleted, the tokens made that day
live until the next midnight UTC, unless someone revokes them at GitLab.

GitLab emails the connected account about each token made and each one revoked, and has no
setting against it, so expect one email a day for each Runner, repository and
purpose. GitLab also sends one email a day about the tokens that are about to
expire, which all of these are, and one a day about those that expired. To keep
them out of a person's mailbox, connect GitLab with an account of its own.

Making these tokens needs the connection's token to have the `api` scope and GitLab
to let its user make personal access tokens; otherwise the transfer fails with
GitLab's status and names the command that enters a token instead.

### Where Kitman cannot make a token

A GitLab older than 19.2, or one that refuses to make a token, needs one entered for each repository and purpose, under
**Settings → Forges** or with the CLI:

```sh
printf %s "$TOKEN" | kitman repo token set <owner/name> --purpose fetch
printf %s "$TOKEN" | kitman repo token set <owner/name> --purpose push
kitman repo token list <owner/name>
kitman repo token remove <owner/name> --purpose push
```

| GitLab          | Token                                                 | Fetch             | Push               |
| --------------- | ----------------------------------------------------- | ----------------- | ------------------ |
| Older than 19.2 | A project access token of that project                | `read_repository` | `write_repository` |
| 19.2 or newer   | A fine-grained personal access token for that project | Code: Download    | Code: Push         |

On 19.2 or newer, `--purpose agent` takes a fine-grained token with Project: Read, Code: Download, Merge Request: Read
and Work Item: Create, for [agents in virtual machines](runner.md#an-agents-access-to-its-forge). An older GitLab can
limit no token to that, so agents there have no access to it. Kitman refuses a token for agents with any other permission in
the project. It asks GitLab again each time an agent needs the token, so one entered before Kitman refused those gives agents
no access either.

Give every fine-grained token the user permission **Personal Access Token: Read** too: GitLab lets a token without it
say nothing of itself. From 19.2 until 19.5 GitLab tells only a token's own user what it may do, so make the token as
the user Kitman's connection belongs to.

Before keeping a token, Kitman asks GitLab what it may do. It refuses one that has ended, reaches another project, or
lacks the purpose's permission. Whoever may bind the repository may enter, list and remove tokens; an agent may not.
Nobody can read a token back. An entered token is used before one Kitman would make. Kitman does not renew it: once it
has ended and Kitman cannot make one, transfers fail and name the command to run. On 19.2 or newer it also refuses a
token with any other user permission than Personal Access Token: Read, since that reaches the person's own account.

A repository that is removed keeps its tokens, and takes new ones, while Kitman's checkpoint refs are still there: a
Runner deletes those once their Run is done, up to 14 days after it failed or was canceled. Kitman then forgets the
tokens.

A connection that was in use before this rule still gives an older GitLab's Runners its own token for 30 days. Kitman
tells the Workspace's owners and admins once, in their Inbox, which repositories need tokens and by which day; for a
private Team none of them is in, it tells the Team's members. Every connection in use at that GitLab gets the same day.
Reconnecting one keeps it; a new connection, one that was disconnected, or one moved to another host has no such days. The API's repository answer says in `runnerAccess` what a repository's Runners get:
`made`, `entered`, `missing` with the `purposes` that lack a token, or `connection` with the day it ends. It is absent until Kitman has read the GitLab's
version, a few minutes after connecting it at most when it answers. An older GitLab that is updated reads `made` within
minutes too.

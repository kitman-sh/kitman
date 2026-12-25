# Sign-in and one-click forges

A deployment registers its own applications with GitHub and GitLab. Each one
switches on a part of onboarding:

| Registered               | Offers                                                          |
| ------------------------ | --------------------------------------------------------------- |
| GitHub OAuth App         | **Continue with GitHub** on the sign-in page                    |
| GitHub App               | **Connect GitHub** for GitHub.com                               |
| GitLab OAuth application | **Continue with GitLab** and, on GitLab.com, **Connect GitLab** |

The web hides each option whose application is not configured. Without the
GitHub App or the GitLab OAuth application, people connect a forge through
the token path under **Settings → Repository connections**, as in the
[enterprise forge runbook](../runbooks/enterprise-forges.md).

Below, `<api>` is the API's public URL (`BETTER_AUTH_URL`) and `<web>` the web's
(`KITMAN_WEB_URL`). Each group of settings must be set together; the API refuses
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
  - Administration: read-only, to read branch protection;
  - Checks: read and write;
  - Contents: read and write, to create and delete branches and merge;
  - Metadata: read-only;
  - Pull requests: read and write.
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

On any GitLab of 19.2 or newer, however it was connected, a Runner never gets the connection's own token. Kitman
makes it a fine-grained personal access token for the one repository, named
`kitman-…`, that may only download or only push code. All the Runner's work in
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
GitLab's status.

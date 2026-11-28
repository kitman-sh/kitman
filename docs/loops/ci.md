# Deploying from CI

A pipeline deploys a Kit through a Deploy Binding: a Workspace owner's or admin's trust in one branch of one repository to deploy one Kit to one layer. The pipeline authenticates with its CI job's OIDC ID token, not a stored secret. Kitman checks the token's signature against the issuer's published keys, that its audience is Kitman's API URL, that it has not expired, and that it comes from the bound repository. A plan is accepted from any branch of it; a deploy only from the bound branch.

A deploy through a binding acts for the person who made it and records the binding on the version (`kitman kit show` prints it). It is refused once that person is no longer a Workspace owner or admin; another owner or admin binds the branch again.

## Binding a branch

The repository must be one of the Workspace's RepoBindings. From a checkout of the Kit, an owner or admin runs:

```sh
kitman deploy bind --branch main                 # deploys to the Workspace
kitman deploy bind --branch main --team API      # deploys to the Team
kitman deploy bindings                           # lists bindings and their ids
kitman deploy unbind <id>
```

`bind` matches the checkout's `origin` remote to a RepoBinding and takes the Kit's name from its build. Settings → Deploy Bindings does the same in the web.

## In the pipeline

`kitman deploy` uses the job's ID token when it finds one: `KITMAN_ID_TOKEN` in GitLab CI, or a token it requests from GitHub Actions for the audience `KITMAN_API_URL`. Pass the Workspace with `--workspace`; the binding decides the layer, so `--team` is optional and, when given, is the Team's id or key. Both pipelines assume `kitman` is on the job's `PATH`, from the image or an install step. A deploy refuses a HEAD that does not descend from the commit the current version was built from, so the job needs the full git history.

### GitLab

```yaml
variables:
  KITMAN_API_URL: https://kitman.example.com
  KITMAN_WORKSPACE_ID: <workspace id>
  GIT_DEPTH: 0

default:
  image: oven/bun:1
  id_tokens:
    KITMAN_ID_TOKEN:
      aud: $KITMAN_API_URL
  before_script:
    - bun install --frozen-lockfile

kitman-plan:
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  script:
    - kitman deploy --plan --workspace "$KITMAN_WORKSPACE_ID"

kitman-deploy:
  rules:
    - if: $CI_COMMIT_BRANCH == "main"
  resource_group: kitman-deploy
  script:
    - kitman deploy --workspace "$KITMAN_WORKSPACE_ID"
```

### GitHub Actions

```yaml
name: Kitman
on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read
  id-token: write

env:
  KITMAN_API_URL: https://kitman.example.com
  KITMAN_WORKSPACE_ID: <workspace id>

jobs:
  kitman:
    runs-on: ubuntu-latest
    concurrency: ${{ github.event_name == 'push' && 'kitman-deploy' || github.run_id }}
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
      - if: github.event_name == 'pull_request'
        run: kitman deploy --plan --workspace "$KITMAN_WORKSPACE_ID"
      - if: github.event_name == 'push'
        run: kitman deploy --workspace "$KITMAN_WORKSPACE_ID"
```

GitHub Actions issues tokens from `https://token.actions.githubusercontent.com`; a GitLab job's come from its instance, the host of the RepoBinding. The audience must equal Kitman's API URL exactly, without a trailing slash.

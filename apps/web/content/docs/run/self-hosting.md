---
title: Self-hosting
description: From a try on your laptop to a server for your team.
---

# Self-hosting

Kitman is source-available. Run it for yourself and your company, for free. The [license](https://github.com/kitman-sh/kitman/blob/master/LICENSE.md) has one no: don't sell it as a hosted service that competes with Kitman's own.

[Your first fetch](/docs/start/first-fetch) starts it on your own machine: one Compose file, two lines of settings. The rest is here.

## On a server

A server gives your team one Kitman, and lets any machine be a Runner. You need a Linux server with Docker, a domain name that points at it, and a proxy that does HTTPS.

Get the same file, in a folder of its own:

```sh
curl -fsSLO https://kitman.sh/compose.yml
```

Give your sign-in app the callback URL `https://kitman.example.com/v1/auth/callback/github`. Then tell Kitman its address, twice:

```ini [.env]
BETTER_AUTH_URL=https://kitman.example.com
KITMAN_WEB_URL=https://kitman.example.com
GITHUB_CLIENT_ID=<client id>
GITHUB_CLIENT_SECRET=<client secret>
```

```sh
docker compose up -d
```

Kitman listens only on the server itself: the app on port 3010, the API on 3002. The proxy puts both on one domain. With [Caddy](https://caddyserver.com), which gets the certificate too, this is all of it:

```txt [Caddyfile]
kitman.example.com {
  @api path /v1/* /.well-known/*
  reverse_proxy @api localhost:3002
  reverse_proxy localhost:3010
}
```

Another proxy? Let it pass WebSockets and large files, and set `X-Forwarded-For`.

> [!WARNING]
> **Anyone who can sign in can make a Workspace.** That is anyone with a GitHub account who can open the page. If that's more than your team, keep Kitman on your private network.

Pick the address with care. When it changes, change the callback URL too, and [pair](/docs/start/machine) each machine again.

## Sign in with GitLab

[Add an application](https://gitlab.com/-/user_settings/applications) on GitLab with the scopes `read_user` and `api`. On your own machine, these are its two redirect URIs:

```txt
http://localhost:3002/v1/auth/callback/gitlab
http://localhost:3010/connect/gitlab
```

On a server, both start with your domain. Then in `.env`:

```ini [.env]
GITLAB_CLIENT_ID=<application id>
GITLAB_CLIENT_SECRET=<secret>
```

The same application gives you **Connect GitLab** in one click. A GitLab of your own? Add its address as `GITLAB_BASE_URL`: you sign in there, and connect it with an access token.

[Sign-in and one-click forges](https://github.com/kitman-sh/kitman/blob/master/docs/operations/forge-apps.md) has every field, also for **Connect GitHub** in one click.

## Settings

They go in `.env`. Run `docker compose up -d` after a change.

| Variable                     | What it does                                                                  |
| ---------------------------- | ----------------------------------------------------------------------------- |
| `KITMAN_RELEASE`             | The version to run, named as its release is. Without it, the newest           |
| `KITMAN_STORAGE_QUOTA_BYTES` | The most each Workspace may store. Without it, there is no limit              |
| `KITMAN_ASSET_S3_…`          | Keeps files in S3-compatible storage: four settings. Without it, in a volume  |
| `KITMAN_FEEDBACK_INTAKE_URL` | `none` keeps feedback about Kitman with you. Without it, it goes to kitman.sh |

[`.env.example`](https://github.com/kitman-sh/kitman/blob/master/.env.example) lists the rest, with what each does.

Every install starts with **Settings → Finding related work** set to `none`. Kitman holds no embeddings keys and makes no outbound embeddings calls; see [Finding related work](/docs/finding-related-work) to configure Runner-local embedders.

## Back up

Kitman made its own secrets the first time it started. Without them, the tokens and Secrets in a backup can't be read. So keep all three, somewhere safe:

```sh
docker compose exec -T postgres pg_dump -U kitman kitman > kitman.sql
```

```sh
docker compose cp api:/run/secrets ./secrets
```

```sh
docker compose cp api:/data/files ./files
```

To bring it back, on this machine or another, put those three beside `compose.yml` and `.env`, with no Kitman there yet:

```sh
docker compose create setup
docker compose cp ./secrets/. setup:/run/secrets
docker compose cp ./files/. setup:/data/files
docker compose up -d --wait postgres
docker compose exec -T postgres psql -q -U kitman kitman < kitman.sql
docker compose up -d
```

`docker compose down` keeps your data. `docker compose down -v` deletes it, secrets included.

## New versions

Kitman ships often. Back up, then:

```sh
docker compose pull && docker compose up -d
```

The database is updated before the rest starts. [Each release](https://github.com/kitman-sh/kitman/releases) says what changed.

## Without Compose

On Kubernetes, or with a Postgres you already have, run the images yourself. Use one version for all four:

| Image                       | What it does                                         |
| --------------------------- | ---------------------------------------------------- |
| `ghcr.io/kitman-sh/web`     | The app                                              |
| `ghcr.io/kitman-sh/api`     | The API, and the CLI it gives to your machines       |
| `ghcr.io/kitman-sh/worker`  | Background work                                      |
| `ghcr.io/kitman-sh/migrate` | Updates the database. Run it before each new version |

Runners in the cluster are [another image](/docs/run/kubernetes).

You also need Postgres with pgvector (Kitman runs on 18), and a place for files: S3-compatible storage, or with one `api` a folder it shares with `worker`, named in `KITMAN_ASSET_LOCAL_DIR`.

Give `api`, `worker` and `migrate` the same settings. Each can also be a file of that name in `/run/secrets`:

| Variable                           | What it is                                                         |
| ---------------------------------- | ------------------------------------------------------------------ |
| `POSTGRES_URL`                     | The database                                                       |
| `BETTER_AUTH_URL`                  | The API's public address                                           |
| `BETTER_AUTH_SECRET`               | At least 32 random characters                                      |
| `KITMAN_WEB_URL`                   | The app's public address                                           |
| `CORS_ORIGINS`                     | The app's origin, such as `https://kitman.example.com`             |
| `KITMAN_CREDENTIAL_ENCRYPTION_KEY` | Encrypts the credentials it keeps: 32 or more random characters    |
| `KITMAN_SECRET_KEYRING`            | Encrypts Secrets: `main:` and what `openssl rand -base64 32` says  |
| `KITMAN_METRICS_TOKEN`             | Who may read `/v1/metrics`: without it, anyone who reaches the API |

And `web` its own:

| Variable                          | What it is                                                       |
| --------------------------------- | ---------------------------------------------------------------- |
| `NUXT_PUBLIC_KITMAN_API_BASE_URL` | The API's public address                                         |
| `NUXT_KITMAN_API_SERVER_URL`      | Where `web` itself reaches the API, if not at its public address |

App and API on two domains? Set `KITMAN_AUTH_COOKIE_DOMAIN` to the part they share, such as `example.com`. The app below a path, such as `https://example.com/app`? Put the path in `KITMAN_WEB_URL`, and give `web` `NUXT_APP_BASE_URL=/app/`.

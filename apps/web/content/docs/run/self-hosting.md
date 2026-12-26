---
title: Self-hosting
description: Run Kitman on your own server, from the same images.
---

# Self-hosting

Kitman is source-available. Run it for yourself and your company, for free. The [license](https://github.com/kitman-sh/kitman/blob/master/LICENSE.md) has one no: don't sell it as a hosted service that competes with Kitman's own.

## Try it on your machine

You sign in with GitHub, through an OAuth app of yours. [Register one](https://github.com/settings/developers) with the callback URL `http://localhost:3002/v1/auth/callback/github`.

```sh
git clone https://github.com/kitman-sh/kitman && cd kitman
```

Put the app's id and secret in a file:

```ini [.env]
GITHUB_CLIENT_ID=<client id>
GITHUB_CLIENT_SECRET=<client secret>
```

```sh
docker compose up -d --build
```

Kitman is at `http://localhost:3010`, its API at `http://localhost:3002`.

## What it's made of

| Image                       | What it does                                         |
| --------------------------- | ---------------------------------------------------- |
| `ghcr.io/kitman-sh/web`     | The app                                              |
| `ghcr.io/kitman-sh/api`     | The API, and the CLI it gives to your machines       |
| `ghcr.io/kitman-sh/worker`  | Background work                                      |
| `ghcr.io/kitman-sh/migrate` | Updates the database. Run it before each new version |

Use one version for all four. You also need Postgres with pgvector (Kitman runs on 18), S3-compatible storage for files, and HTTPS in front.

## Settings

Give `api`, `worker` and `migrate` the same ones:

| Variable                           | What it is                                                        |
| ---------------------------------- | ----------------------------------------------------------------- |
| `POSTGRES_URL`                     | The database                                                      |
| `BETTER_AUTH_URL`                  | The API's public address                                          |
| `BETTER_AUTH_SECRET`               | At least 32 random characters                                     |
| `KITMAN_WEB_URL`                   | The app's public address                                          |
| `CORS_ORIGINS`                     | The app's origin, such as `https://kitman.example.com`            |
| `KITMAN_AUTH_COOKIE_DOMAIN`        | The domain the app and the API share, such as `example.com`       |
| `KITMAN_CREDENTIAL_ENCRYPTION_KEY` | Encrypts the credentials it keeps: 32 or more random characters   |
| `KITMAN_SECRET_KEYRING`            | Encrypts Secrets: `main:` and what `openssl rand -base64 32` says |
| `KITMAN_ASSET_S3_…`                | Where files go: four settings, in `.env.example`                  |

And `web` its two:

| Variable                          | What it is               |
| --------------------------------- | ------------------------ |
| `NUXT_PUBLIC_KITMAN_API_BASE_URL` | The API's public address |
| `NUXT_PUBLIC_KITMAN_WEB_BASE_URL` | The app's public address |

[`.env.example`](https://github.com/kitman-sh/kitman/blob/master/.env.example) lists the rest, with what each does.

To serve the app below a path, such as `https://example.com/app`, put the path in both addresses of the app, and give `web` `NUXT_APP_BASE_URL=/app/`.

Anyone who can sign in can make a Workspace. If that is more than your team, set `KITMAN_STORAGE_QUOTA_BYTES`, the most each Workspace may store. Without it, there is no limit.

Feedback about Kitman goes to kitman.sh. `KITMAN_FEEDBACK_INTAKE_URL=none` keeps it with you.

## Sign-in

Register an OAuth app on GitHub or GitLab and give the API its id and secret. [Sign-in and one-click forges](https://github.com/kitman-sh/kitman/blob/master/docs/operations/forge-apps.md) has every field to fill in, also for **Connect GitHub**.

## Point your machine at it

**Runners → Pair a machine** shows the command, with your API's address in it. It installs the `kitman` that came with your API.

The one you built from source has none to give. There, take the CLI from npm, pair with the code the command ends in, and keep the Runner open in a terminal:

```sh
bun add --global @kitman-sh/cli
```

```sh
kitman pair <pairing code> --api-url http://localhost:3002
```

```sh
kitman runner start --runner <runner>
```

## New versions

Kitman ships often. Back up Postgres, run `migrate`, then start the new images. [Each release](https://github.com/kitman-sh/kitman/releases) says what changed.

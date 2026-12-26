---
title: Self-hosting
description: Run Kitman on your own server, from the same images.
---

# Self-hosting

Kitman is source-available. Run it for yourself and your company, for free. The [license](https://github.com/kitman-sh/kitman/blob/master/LICENSE.md) has one no: don't sell it as a hosted service that competes with Kitman's own.

## Try it on your machine

```sh
git clone https://github.com/kitman-sh/kitman && cd kitman
```

```sh
docker compose up -d --build
```

The web is at `http://localhost:3010`, the API at `http://localhost:3002`. To sign in, it needs an OAuth app of yours: see below.

## What it's made of

| Image                       | What it does                                         |
| --------------------------- | ---------------------------------------------------- |
| `ghcr.io/kitman-sh/web`     | The app                                              |
| `ghcr.io/kitman-sh/api`     | The API, and the CLI it gives to your machines       |
| `ghcr.io/kitman-sh/worker`  | Background work                                      |
| `ghcr.io/kitman-sh/migrate` | Updates the database. Run it before each new version |

Use one version for all four. You also need Postgres with pgvector (Kitman runs on 18), S3-compatible storage for files, and HTTPS in front.

## Settings

Set these first:

| Variable                           | What it is                        |
| ---------------------------------- | --------------------------------- |
| `POSTGRES_URL`                     | The database                      |
| `BETTER_AUTH_URL`                  | The API's public address          |
| `BETTER_AUTH_SECRET`               | At least 32 random characters     |
| `KITMAN_WEB_URL`                   | The app's public address          |
| `KITMAN_CREDENTIAL_ENCRYPTION_KEY` | Encrypts the credentials it keeps |
| `KITMAN_SECRET_KEYRING`            | Encrypts Secrets                  |
| `KITMAN_HOSTING`                   | `self_hosted`                     |

[`.env.example`](https://github.com/kitman-sh/kitman/blob/master/.env.example) lists the rest, with what each does.

To serve the app below a path, such as `https://example.com/app`, put the path in `KITMAN_WEB_URL` and give the web `NUXT_APP_BASE_URL=/app/`.

Anyone who can sign in can make a Workspace. If that is more than your team, set `KITMAN_STORAGE_QUOTA_BYTES`, the most each Workspace may store. Without it, there is no limit.

Feedback about Kitman goes to kitman.sh. `KITMAN_FEEDBACK_INTAKE_URL=none` keeps it with you.

## Sign-in

Register an OAuth app on GitHub or GitLab and give the API its id and secret. [Sign-in and one-click forges](https://github.com/kitman-sh/kitman/blob/master/docs/operations/forge-apps.md) has every field to fill in, also for **Connect GitHub**.

## Point your machine at it

```sh
kitman pair <pairing code> --api-url https://kitman-api.example.com
```

The command your own web shows has it already.

## New versions

Kitman ships often. Back up Postgres, run `migrate`, then start the new images. [Each release](https://github.com/kitman-sh/kitman/releases) says what changed.

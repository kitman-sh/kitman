# The site and the app on one domain

Kitman has two web images. `ghcr.io/kitman-sh/site` is the public site: the landing page, the docs and the changelog. `ghcr.io/kitman-sh/web` is the app. This page puts both on one domain, with the app below `/app`:

| Address                                | Goes to                                        |
| -------------------------------------- | ---------------------------------------------- |
| `https://example.com/app` and below it | The `web` image, port 3000, with its path kept |
| `https://example.com/`, all the rest   | The `site` image, port 3000                    |
| `https://api.example.com`              | The `api` image, port 3000                     |

You need the site only to host the pages of kitman.sh yourself. Its links, sitemap and share images name the domain in [`apps/site/shared/site.ts`](../../apps/site/shared/site.ts), so change that and build the image again. To run only the app, leave the site out: the app works at the root of a domain without any of this.

## Settings

| Setting                           | On    | Value                     |
| --------------------------------- | ----- | ------------------------- |
| `NUXT_APP_BASE_URL`               | `web` | `/app/`                   |
| `NUXT_PUBLIC_KITMAN_API_BASE_URL` | `web` | `https://api.example.com` |
| `NUXT_KITMAN_API_SERVER_URL`      | `web` | `http://api:3000`         |
| `KITMAN_WEB_URL`                  | `api` | `https://example.com/app` |
| `BETTER_AUTH_URL`                 | `api` | `https://api.example.com` |
| `CORS_ORIGINS`                    | `api` | `https://example.com`     |
| `KITMAN_AUTH_COOKIE_DOMAIN`       | `api` | `example.com`             |

`NUXT_KITMAN_API_SERVER_URL` is how the `web` container itself reaches the API, to see who is signed in. Leave it out if the container can use the public address; if it can reach neither, the app answers 503.

The site has no settings. When `KITMAN_WEB_URL` changes, change the callback addresses at GitHub and GitLab too, as [Sign-in and one-click forges](forge-apps.md) says.

The API counts sign-ins and pairing codes for each address. It takes that from the last `X-Forwarded-For` hop, which your proxy adds. Behind Cloudflare that hop is Cloudflare's own, so set `KITMAN_CLIENT_ADDRESS_HEADER=cf-connecting-ip` on `api`. Name only a header that your proxy always sets itself: anyone can send one.

## The proxy

It must pass `/app` on as it is, not strip it, and let WebSockets through to the API: the app and the Runners hold one open.

With Caddy, which also gets the certificates:

```caddyfile
example.com {
	@app path /app /app/*
	reverse_proxy @app web:3000
	reverse_proxy site:3000
}

api.example.com {
	reverse_proxy api:3000
}
```

With nginx:

```nginx
map $http_upgrade $connection_upgrade {
  default upgrade;
  ''      close;
}

server {
  listen 443 ssl;
  server_name example.com;
  ssl_certificate     /etc/nginx/tls/example.com.crt;
  ssl_certificate_key /etc/nginx/tls/example.com.key;

  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;

  location = /app { proxy_pass http://web:3000; }
  location /app/  { proxy_pass http://web:3000; }
  location /      { proxy_pass http://site:3000; }
}

server {
  listen 443 ssl;
  server_name api.example.com;
  ssl_certificate     /etc/nginx/tls/api.example.com.crt;
  ssl_certificate_key /etc/nginx/tls/api.example.com.key;

  # Files and Kits go through here.
  client_max_body_size 0;

  location / {
    proxy_pass http://api:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    # A quiet live connection is not a dead one.
    proxy_read_timeout 1h;
    proxy_buffering off;
  }
}
```

## Old addresses

An app that was at the root has links out in the world: in messages, pull requests and notifications. The site sends each of the app's own pages on to the same page below `/app`, so `/inbox` becomes `/app/inbox`, and `/knowledge/docs/cli` becomes `/docs/cli`. A new page of the app needs no entry; the list is only of pages that were once at the root.

## Check it

```sh
curl https://example.com/healthz           # {"ok":true}, from the site
curl https://example.com/app/healthz       # the same, from the app
curl -I https://example.com/inbox          # 307, to /app/inbox
curl -I https://example.com/docs/cli.md    # 200, text/markdown
```

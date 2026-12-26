<!-- Written by scripts/project-type-hosts.ts from the files in project-types/. Do not edit it. -->

# Which addresses does each type of project need?

Each project below was installed, tested and, where it has a Dockerfile, built in Kitman's default Environment image, with every address refused but the ones listed for it.

| Type | Install | Test | Build | Addresses |
| --- | --- | --- | --- | --- |
| Bun | passes, 16 s | passes, 11 s | passes, 88 s | `registry.npmjs.org` (uploads), `mise-versions.jdx.dev` (counts use), `github.com` (uploads), `release-assets.githubusercontent.com`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com` |
| Node with npm | passes, 11 s | passes, 40 s | passes, 27 s | `registry.npmjs.org` (uploads), `nodejs.org`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com` |
| Node with pnpm | passes, 13 s | passes, 4 s | passes, 111 s | `registry.npmjs.org` (uploads), `mise-versions.jdx.dev` (counts use), `nodejs.org`, `github.com` (uploads), `release-assets.githubusercontent.com`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com` |
| Nuxt with browser tests (Playwright) | passes, 14 s | passes, 69 s | passes, 40 s | `registry.npmjs.org` (uploads), `nodejs.org`, `mcr.microsoft.com`, `*.data.mcr.microsoft.com`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com` |

## How an address got here

`bun scripts/project-type-hosts.ts <type>` repeats all of it for one type, and writes its file in [`project-types`](project-types) and this page. The types are the names of those files. It needs KVM, Docker and a systemd user manager, and took 10 to 20 minutes for each of these.

1. A VM starts with `PackageRegistryHosts` as its list. When a step fails, the names it was refused are added and it runs again. A name that has no class yet is never opened: the script stops and asks for one.
2. For each address reached or added, a fresh VM runs every step without it. If they do as well as before, it is dropped for good; an address that takes uploads is tried first. If one fails and the address was refused in it, the address stays, with that step and what it said. A step that cannot pass even with all it asks for keeps each address it was refused, so that the reason given for it is not a refusal.
3. A last fresh VM runs with only the addresses that stayed. Its results are the ones here.

The VM's names resolve inside it, and Kitman's Egress decides each connection by the name it carries.

## What this does not show

- The checkout comes from the machine, so a repository's own host is not in a list.
- One project stands for its type. Another can need more, such as one whose packages download files as they install.
- A download host can depend on where and when it is asked: Docker Hub and GitHub may name another one.
- Where two addresses can stand in for each other, only one is listed. The other was refused without harm.
- The times are from one run on a machine that did other work too.
- An address without a mark for uploads was not proven to refuse them. The marks name what is documented, and so do those for counting use.
- Usage data: these addresses are never opened, and a step that reaches for one is listed as refused: `telemetry.nuxt.com`, `bun.report`. A type that lists none did not reach for one in its last run; that does not show that its tools never would.
- Only x64 was run, unless a file says otherwise.

## Bun

[BlackHole1/Mewte](https://github.com/BlackHole1/Mewte/tree/276d27b9cd9b3c6e25ca877c5ba50795cb911a74) at `276d27b9cd9b3c6e25ca877c5ba50795cb911a74`, run on 2026-12-26 in a VM with 2 processors and 4096 MiB, with smolvm 1.45.0 on x64 and image `sha256:f625d191d8c0db2d305caef5a53aa2b39d2495c7fc4ea2638d0df5ec44f0bfa4`.

- install: `mise use --global bun@1.4.2 && bun install --frozen-lockfile`
- test: `bun run test`
- build: `docker build .`

| Address | Class | Fails without it | What the step then says | Marks |
| --- | --- | --- | --- | --- |
| `registry.npmjs.org` | registries and their file hosts | install | `error: failed to download @types/estree@1.0.9: ConnectionClosed` | **takes uploads**: [anyone with an account can publish a package](https://docs.npmjs.com/creating-and-publishing-unscoped-public-packages) |
| `mise-versions.jdx.dev` | toolchain downloads | install | `mise ERROR Failed to install core:bun@1.4.2: failed to read GitHub releases of oven-sh/bun from mise-versions.jdx.dev (error sending request: client error (Connect): Connection reset by peer (os error 104)), and from api.github.com after it: error sending request: client error (Connect): Connection …` | **counts use**: [it logs the IP address, path and User-Agent of each request for up to 35 days, and makes usage counts of them](https://github.com/jdx/mise/blob/v2026.12.17/settings.toml#L5627-L5632) |
| `github.com` | GitHub downloads | install | `mise WARN  HTTP GET https://github.com/oven-sh/bun/releases/download/bun-v1.4.2/bun-linux-x64.zip attempt 1 failed after 7.9ms (transient): error sending request; retrying in 197.545213ms` | **takes uploads**: [anyone with an account can push to a repository](https://docs.github.com/en/get-started/using-git/pushing-commits-to-a-remote-repository) |
| `release-assets.githubusercontent.com` | GitHub downloads | install | `mise ERROR Failed to install core:bun@1.4.2: error sending request: client error (Connect): Connection reset by peer (os error 104)` |  |
| `registry-1.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: failed to resolve source metadata for docker.io/docker/dockerfile:1: failed to do request: Head "https://registry-1.docker.io/v2/docker/dockerfile/manifests/1": read tcp 100.96.0.2:34432->198.18.0.2:443: read: connection reset by peer` | **takes uploads**: [anyone with an account can push an image](https://docs.docker.com/docker-hub/repos/manage/hub-images/push/) |
| `auth.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: failed to fetch anonymous token: Get "https://auth.docker.io/token": read tcp 100.96.0.2:48566->198.18.0.2:443: read: connection reset by peer` |  |
| `production.cloudfront.docker.com` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: failed to resolve source metadata for docker.io/docker/dockerfile:1: failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://production.cloudfront.docker.com/registry-v2/docker/registry/v2/blobs/sha256/9f/9f6532f13aff6f7b95b5a64912de3a…` |  |

No name was refused in the last run.

Egress also closed these in build, for the reason given: a connection without a name (no_name).

## Node with npm

[anvilnine/artifacts](https://github.com/anvilnine/artifacts/tree/2ace81e639cb207bf36fe92bed1b20c8e87eaf04) at `2ace81e639cb207bf36fe92bed1b20c8e87eaf04`, run on 2026-12-26 in a VM with 2 processors and 4096 MiB, with smolvm 1.45.0 on x64 and image `sha256:f625d191d8c0db2d305caef5a53aa2b39d2495c7fc4ea2638d0df5ec44f0bfa4`.

- install: `mise use --global node@22.24.0 && npm ci`
- test: `npm test`
- build: `docker build .`

| Address | Class | Fails without it | What the step then says | Marks |
| --- | --- | --- | --- | --- |
| `registry.npmjs.org` | registries and their file hosts | install | `npm error Exit handler never called!` | **takes uploads**: [anyone with an account can publish a package](https://docs.npmjs.com/creating-and-publishing-unscoped-public-packages) |
| `nodejs.org` | toolchain downloads | install | `mise WARN  HTTP GET https://nodejs.org/dist/index.json attempt 3 failed after 2.5ms (transient): error sending request; retrying in 2.408999141s` |  |
| `registry-1.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: node:22-slim: failed to resolve source metadata for docker.io/library/node:22-slim: failed to do request: Head "https://registry-1.docker.io/v2/library/node/manifests/22-slim": read tcp 100.96.0.2:36638->198.18.0.2:443: read: connection reset by peer` | **takes uploads**: [anyone with an account can push an image](https://docs.docker.com/docker-hub/repos/manage/hub-images/push/) |
| `auth.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: failed to fetch anonymous token: Get "https://auth.docker.io/token": read tcp 100.96.0.2:59260->198.18.0.2:443: read: connection reset by peer` |  |
| `production.cloudfront.docker.com` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: node:22-slim: failed to resolve source metadata for docker.io/library/node:22-slim: failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://production.cloudfront.docker.com/registry-v2/docker/registry/v2/blobs/sha256/ba/baccf1d445c2dd8…` |  |

Refused in the last run, which the steps did without: `mise-versions.jdx.dev` in install.

## Node with pnpm

[edwinhern/express-typescript](https://github.com/edwinhern/express-typescript/tree/983fa0413659cd921c5754b00f7817903eb91364) at `983fa0413659cd921c5754b00f7817903eb91364`, run on 2026-12-26 in a VM with 2 processors and 4096 MiB, with smolvm 1.45.0 on x64 and image `sha256:f625d191d8c0db2d305caef5a53aa2b39d2495c7fc4ea2638d0df5ec44f0bfa4`.

- install: `mise install && pnpm install --frozen-lockfile`
- test: `pnpm test`
- build: `docker build .`

| Address | Class | Fails without it | What the step then says | Marks |
| --- | --- | --- | --- | --- |
| `registry.npmjs.org` | registries and their file hosts | install | `FetchError: request to https://registry.npmjs.org/@asteasolutions/zod-to-openapi/-/zod-to-openapi-7.3.4.tgz failed, reason: read ECONNRESET` | **takes uploads**: [anyone with an account can publish a package](https://docs.npmjs.com/creating-and-publishing-unscoped-public-packages) |
| `mise-versions.jdx.dev` | toolchain downloads | install | `note: aqua:pnpm/pnpm@10.33.0 was not checked against its version list, which could not be fetched: failed to read GitHub releases of pnpm/pnpm from mise-versions.jdx.dev (error sending request: client error (Connect): Connection reset by peer (os error 104)), and from api.github.com after it: error …` | **counts use**: [it logs the IP address, path and User-Agent of each request for up to 35 days, and makes usage counts of them](https://github.com/jdx/mise/blob/v2026.12.17/settings.toml#L5627-L5632) |
| `nodejs.org` | toolchain downloads | install | `mise WARN  HTTP GET https://nodejs.org/dist/v23.11.1/node-v23.11.1-linux-x64.tar.gz attempt 3 failed after 18.9ms (transient): error sending request; retrying in 2.585916267s` |  |
| `github.com` | GitHub downloads | install | `mise WARN  HTTP GET https://github.com/pnpm/pnpm/releases/download/v10.33.0/pnpm-linux-x64 attempt 3 failed after 8.2ms (transient): error sending request; retrying in 3.582137764s` | **takes uploads**: [anyone with an account can push to a repository](https://docs.github.com/en/get-started/using-git/pushing-commits-to-a-remote-repository) |
| `release-assets.githubusercontent.com` | GitHub downloads | install | `mise ERROR Failed to install aqua:pnpm/pnpm@10.33.0: error sending request: client error (Connect): Connection reset by peer (os error 104)` |  |
| `registry-1.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: node:23.11.1-alpine: failed to resolve source metadata for docker.io/library/node:23.11.1-alpine: failed to do request: Head "https://registry-1.docker.io/v2/library/node/manifests/23.11.1-alpine": read tcp 100.96.0.2:47484->198.18.0.2:443: read: connection r…` | **takes uploads**: [anyone with an account can push an image](https://docs.docker.com/docker-hub/repos/manage/hub-images/push/) |
| `auth.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: failed to fetch anonymous token: Get "https://auth.docker.io/token": read tcp 100.96.0.2:54258->198.18.0.2:443: read: connection reset by peer` |  |
| `production.cloudfront.docker.com` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: node:23.11.1-slim: failed to resolve source metadata for docker.io/library/node:23.11.1-slim: failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://production.cloudfront.docker.com/registry-v2/docker/registry/v2/blobs/sha256/16/16ec6…` |  |

No name was refused in the last run.

## Nuxt with browser tests (Playwright)

[mohammedwahba2/nuxt-playwright](https://github.com/mohammedwahba2/nuxt-playwright/tree/50914306237df7a49806e7f81d44f99619ba98ad) at `50914306237df7a49806e7f81d44f99619ba98ad`, run on 2026-12-26 in a VM with 2 processors and 4096 MiB, with smolvm 1.45.0 on x64 and image `sha256:f625d191d8c0db2d305caef5a53aa2b39d2495c7fc4ea2638d0df5ec44f0bfa4`.

- install: `mise use --global node@22.24.0 && npm ci`
- test: `docker run --rm --ipc=host --volume "$PWD:/work" --workdir /work mcr.microsoft.com/playwright:v1.60.0-noble npm test`
- build: `docker build .`

| Address | Class | Fails without it | What the step then says | Marks |
| --- | --- | --- | --- | --- |
| `registry.npmjs.org` | registries and their file hosts | install | `npm error network request to https://registry.npmjs.org/@parcel/watcher-wasm/-/watcher-wasm-2.5.6.tgz failed, reason: read ECONNRESET` | **takes uploads**: [anyone with an account can publish a package](https://docs.npmjs.com/creating-and-publishing-unscoped-public-packages) |
| `nodejs.org` | toolchain downloads | install | `mise WARN  HTTP GET https://nodejs.org/dist/index.json attempt 3 failed after 1.7ms (transient): error sending request; retrying in 2.723735798s` |  |
| `mcr.microsoft.com` | Docker Hub and other public image registries | test | `docker: Error response from daemon: failed to resolve reference "mcr.microsoft.com/playwright:v1.60.0-noble": failed to do request: Head "https://mcr.microsoft.com/v2/playwright/manifests/v1.60.0-noble": read tcp 100.96.0.2:49024->198.18.0.2:443: read: connection reset by peer` |  |
| `*.data.mcr.microsoft.com` | Docker Hub and other public image registries | test | `docker: failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://westeurope.data.mcr.microsoft.com/42012bb2682a4d76ba7fa17a9d9a9162-qb2vm9uiex//docker/registry/v2/blobs/sha256/ab/ab853f51b03036cd52e74771c2dd07ee1471c408645048e928af67db6beae6d7/data": read tcp 100.96.0.2:50324-…` | wildcard: the image layers come from a host per region, and [Microsoft asks for the wildcard](https://github.com/microsoft/ContainerRegistry/blob/eb98065e3b860d9cc87c6ab8613fc13662d07557/docs/client-firewall-rules.md) |
| `registry-1.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: node:20-alpine: failed to resolve source metadata for docker.io/library/node:20-alpine: failed to do request: Head "https://registry-1.docker.io/v2/library/node/manifests/20-alpine": read tcp 100.96.0.2:53164->198.18.0.2:443: read: connection reset by peer` | **takes uploads**: [anyone with an account can push an image](https://docs.docker.com/docker-hub/repos/manage/hub-images/push/) |
| `auth.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: failed to fetch anonymous token: Get "https://auth.docker.io/token": read tcp 100.96.0.2:41226->198.18.0.2:443: read: connection reset by peer` |  |
| `production.cloudfront.docker.com` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: node:20-alpine: failed to resolve source metadata for docker.io/library/node:20-alpine: failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://production.cloudfront.docker.com/registry-v2/docker/registry/v2/blobs/sha256/11/11cedc39e66…` |  |

Refused in the last run, which the steps did without: `mise-versions.jdx.dev` in install.

- The test runs in Playwright's own container, on the Docker in the VM, with all four of the project's browser settings: Chromium, Firefox, WebKit and a mobile Chromium.
- Without that container the test cannot pass in this image. Measured by hand on 2026-12-26 with Chromium alone, installed by `npx playwright install chromium`: its 7 browser tests failed, as the image lacks 19 shared libraries the browser needs, the first being `libglib-2.0.so.0`, and nothing was refused. `npx playwright install-deps chromium` cannot add them: `sudo: a password is required`.
- That install failed without `cdn.playwright.dev` (toolchain downloads) and without `storage.googleapis.com` (toolchain downloads, **takes uploads**: [anyone with an account can upload to a bucket](https://cloud.google.com/storage/docs/uploading-objects)), so installing browsers in the VM would add both. They are not in the table, as the container needs neither.

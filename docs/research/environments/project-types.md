<!-- Written by scripts/project-type-hosts.ts from the files in project-types/. Do not edit it. -->

# Which addresses does each type of project need?

Each project below was installed, tested and, where it has a Dockerfile, built in Kitman's default Environment image, with every address refused but the ones listed for it.

| Type | Install | Test | Build | Addresses |
| --- | --- | --- | --- | --- |
| Bun | passes, 16 s | passes, 11 s | passes, 88 s | `registry.npmjs.org` (uploads), `mise-versions.jdx.dev` (counts use), `github.com` (uploads), `release-assets.githubusercontent.com`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com` |
| Go | passes, 7 s | passes, 47 s | passes, 63 s | `proxy.golang.org` (counts use), `mise-versions.jdx.dev` (counts use), `dl.google.com`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com` |
| Node with npm | passes, 11 s | passes, 40 s | passes, 27 s | `registry.npmjs.org` (uploads), `nodejs.org`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com` |
| Node with pnpm | passes, 13 s | passes, 4 s | passes, 111 s | `registry.npmjs.org` (uploads), `mise-versions.jdx.dev` (counts use), `nodejs.org`, `github.com` (uploads), `release-assets.githubusercontent.com`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com` |
| Nuxt with browser tests (Playwright) | passes, 14 s | passes, 69 s | passes, 40 s | `registry.npmjs.org` (uploads), `nodejs.org`, `mcr.microsoft.com`, `*.data.mcr.microsoft.com`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com` |
| Python with pip and compiled packages | passes, 26 s | passes, 2 s | passes, 89 s | `pypi.org`, `files.pythonhosted.org` (counts use), `mise-versions.jdx.dev` (counts use), `github.com` (uploads), `release-assets.githubusercontent.com`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com`, `deb.debian.org` |
| Python with uv | passes, 9 s | passes, 3 s | passes, 178 s | `pypi.org`, `files.pythonhosted.org` (counts use), `mise-versions.jdx.dev` (counts use), `github.com` (uploads), `release-assets.githubusercontent.com`, `tuf-repo-cdn.sigstore.dev`, `ghcr.io` (uploads), `registry-1.docker.io` (uploads), `auth.docker.io`, `pkg-containers.githubusercontent.com`, `production.cloudfront.docker.com` |
| Rust | passes, 41 s | passes, 233 s | passes, 89 s | `static.crates.io` (counts use), `index.crates.io`, `conda.anaconda.org` (counts use), `mise-versions.jdx.dev` (counts use), `sh.rustup.rs`, `static.rust-lang.org`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com`, `deb.debian.org` |

## How an address got here

`bun scripts/project-type-hosts.ts <type>` repeats all of it for one type, and writes its file in [`project-types`](project-types) and this page. The types are the names of those files. It needs KVM, Docker and a systemd user manager, and took 10 to 20 minutes for most of these, and up to an hour for Rust.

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

## Go

[basecamp/kamal-proxy](https://github.com/basecamp/kamal-proxy/tree/274d42aff96d69a81fcc924824b159904c5c312d) at `274d42aff96d69a81fcc924824b159904c5c312d`, run on 2026-12-26 in a VM with 2 processors and 4096 MiB, with smolvm 1.45.0 on x64 and image `sha256:f625d191d8c0db2d305caef5a53aa2b39d2495c7fc4ea2638d0df5ec44f0bfa4`.

- install: `mise use --global go@1.27.5 && go mod download`
- test: `go test ./...`
- build: `docker build .`

| Address | Class | Fails without it | What the step then says | Marks |
| --- | --- | --- | --- | --- |
| `proxy.golang.org` | registries and their file hosts | install | `go: github.com/beorn7/perks@v1.0.1: Get "https://proxy.golang.org/github.com/beorn7/perks/@v/v1.0.1.mod": read tcp 100.96.0.2:36730->198.18.0.2:443: read: connection reset by peer` | **counts use**: [it logs the IP address and details of each request, and keeps IP addresses for up to 30 days](https://proxy.golang.org/privacy) |
| `mise-versions.jdx.dev` | toolchain downloads | install | `mise WARN  HTTP GET https://mise-versions.jdx.dev/data/go.toml attempt 1 failed after 35.6ms (transient): error sending request; retrying in 143.770106ms` | **counts use**: [it logs the IP address, path and User-Agent of each request for up to 35 days, and makes usage counts of them](https://github.com/jdx/mise/blob/v2026.12.17/settings.toml#L5627-L5632) |
| `dl.google.com` | toolchain downloads | install | `mise WARN  HTTP GET https://dl.google.com/go/go1.27.5.linux-amd64.tar.gz attempt 3 failed after 1.6ms (transient): error sending request; retrying in 2.950721114s` |  |
| `registry-1.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: golang:1.27.5: failed to resolve source metadata for docker.io/library/golang:1.27.5: failed to do request: Head "https://registry-1.docker.io/v2/library/golang/manifests/1.27.5": read tcp 100.96.0.2:49526->198.18.0.2:443: read: connection reset by peer` | **takes uploads**: [anyone with an account can push an image](https://docs.docker.com/docker-hub/repos/manage/hub-images/push/) |
| `auth.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: failed to fetch anonymous token: Get "https://auth.docker.io/token": read tcp 100.96.0.2:39252->198.18.0.2:443: read: connection reset by peer` |  |
| `production.cloudfront.docker.com` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: golang:1.27.5: failed to resolve source metadata for docker.io/library/golang:1.27.5: failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://production.cloudfront.docker.com/registry-v2/docker/registry/v2/blobs/sha256/78/78748f114251b…` |  |

No name was refused in the last run.

- mise fetches every tool this project needs, so its image has to hold nothing more. It has no C compiler, which only a project that uses cgo needs.
- `sum.golang.org` was not asked, as the project's `go.sum` holds every checksum. Measured by hand on 2026-12-26: without `go.sum`, `go mod download` failed when it could not reach `sum.golang.org`. A change that adds or updates a module needs it.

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

## Python with pip and compiled packages

[glaucojrcarvalho/customer-churn-saas](https://github.com/glaucojrcarvalho/customer-churn-saas/tree/d162c62e944c274e391c7e02b55bf7c37c1c04ab) at `d162c62e944c274e391c7e02b55bf7c37c1c04ab`, run on 2026-12-26 in a VM with 2 processors and 4096 MiB, with smolvm 1.45.0 on x64 and image `sha256:f625d191d8c0db2d305caef5a53aa2b39d2495c7fc4ea2638d0df5ec44f0bfa4`.

- install: `mise use --global python@3.11.14 && python -m venv .venv && .venv/bin/pip install -r requirements.txt`
- test: `.venv/bin/python -m pytest`
- build: `docker build .`

| Address | Class | Fails without it | What the step then says | Marks |
| --- | --- | --- | --- | --- |
| `pypi.org` | registries and their file hosts | install | `WARNING: Retrying (Retry(total=0, connect=None, read=None, redirect=None, status=None)) after connection broken by 'ProtocolError('Connection aborted.', ConnectionResetError(104, 'Connection reset by peer'))': /simple/fastapi/` |  |
| `files.pythonhosted.org` | registries and their file hosts | install | `ERROR: Could not install packages due to an OSError: HTTPSConnectionPool(host='files.pythonhosted.org', port=443): Max retries exceeded with url: /packages/c9/14/bbe7776356ef01f830f8085ca3ac2aea59c73727b6ffaa757abeb7d2900b/fastapi-0.115.2-py3-none-any.whl.metadata (Caused by ProtocolError('Connectio…` | **counts use**: [its download logs are published as a dataset, with the installer, system and country of each download](https://packaging.python.org/en/latest/guides/analyzing-pypi-package-downloads/) |
| `mise-versions.jdx.dev` | toolchain downloads | install | `mise WARN  HTTP GET https://mise-versions.jdx.dev/data/python-precompiled-x86_64-unknown-linux-gnu.gz attempt 3 failed after 1.5ms (transient): error sending request; retrying in 2.49890434s` | **counts use**: [it logs the IP address, path and User-Agent of each request for up to 35 days, and makes usage counts of them](https://github.com/jdx/mise/blob/v2026.12.17/settings.toml#L5627-L5632) |
| `github.com` | GitHub downloads | install | `mise WARN  HTTP GET https://github.com/astral-sh/python-build-standalone/releases/download/20260211/cpython-3.11.14+20260211-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz attempt 3 failed after 1.6ms (transient): error sending request; retrying in 3.516411924s` | **takes uploads**: [anyone with an account can push to a repository](https://docs.github.com/en/get-started/using-git/pushing-commits-to-a-remote-repository) |
| `release-assets.githubusercontent.com` | GitHub downloads | install | `mise ERROR Failed to install core:python@3.11.14: error sending request: client error (Connect): Connection reset by peer (os error 104)` |  |
| `registry-1.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: python:3.11-slim: failed to resolve source metadata for docker.io/library/python:3.11-slim: failed to do request: Head "https://registry-1.docker.io/v2/library/python/manifests/3.11-slim": read tcp 100.96.0.2:52288->198.18.0.2:443: read: connection reset by p…` | **takes uploads**: [anyone with an account can push an image](https://docs.docker.com/docker-hub/repos/manage/hub-images/push/) |
| `auth.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: failed to fetch anonymous token: Get "https://auth.docker.io/token": read tcp 100.96.0.2:33654->198.18.0.2:443: read: connection reset by peer` |  |
| `production.cloudfront.docker.com` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: python:3.11-slim: failed to resolve source metadata for docker.io/library/python:3.11-slim: failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://production.cloudfront.docker.com/registry-v2/docker/registry/v2/blobs/sha256/17/179b34b…` |  |
| `deb.debian.org` | Debian and Ubuntu packages | build | `7.555 W: Failed to fetch http://deb.debian.org/debian-security/dists/trixie-security/InRelease  Connection failed [IP: 198.18.0.2 80]` |  |

Refused in the last run, which the steps did without: `tuf-repo-cdn.sigstore.dev` in install.

- mise fetches every tool this project needs, so its image has to hold nothing more. Its compiled packages, such as numpy, pandas and scikit-learn, come as wheels.
- A package without a wheel needs a C compiler, which the image does not have. Measured by hand on 2026-12-26: `pip install --no-binary psutil psutil==7.0.0` failed, as there was no `cc`, and passed after `mise use --global conda:gcc@16.2.0`, which adds `conda.anaconda.org`. A project's own image can hold `gcc` instead.
- Where `tuf-repo-cdn.sigstore.dev` is refused, mise installs Python all the same, and warns that it could not check one of its signatures.
- `deb.debian.org` is asked over plain HTTP, on port 80.

## Python with uv

[angelospanag/fastapi-uv-starter](https://github.com/angelospanag/fastapi-uv-starter/tree/0defb771bdb9274f9284dcadff0e1eba720e36da) at `0defb771bdb9274f9284dcadff0e1eba720e36da`, run on 2026-12-26 in a VM with 2 processors and 4096 MiB, with smolvm 1.45.0 on x64 and image `sha256:f625d191d8c0db2d305caef5a53aa2b39d2495c7fc4ea2638d0df5ec44f0bfa4`.

- install: `mise install && uv sync --frozen`
- test: `uv run pytest`
- build: `docker build .`

| Address | Class | Fails without it | What the step then says | Marks |
| --- | --- | --- | --- | --- |
| `pypi.org` | registries and their file hosts | install | `cause: error sending request for url (https://pypi.org/simple/setuptools/)` |  |
| `files.pythonhosted.org` | registries and their file hosts | install | `cause: error sending request for url (https://files.pythonhosted.org/packages/39/88/4131c51ff87b7cd7f82a1194d0c0a2b7ca68c72d9da04c3b7e69ab91a79f/pydantic_settings-2.16.2-py3-none-any.whl)` | **counts use**: [its download logs are published as a dataset, with the installer, system and country of each download](https://packaging.python.org/en/latest/guides/analyzing-pypi-package-downloads/) |
| `mise-versions.jdx.dev` | toolchain downloads | install | `note: aqua:astral-sh/uv@0.13.7 was not checked against its version list, which could not be fetched: failed to read GitHub releases of astral-sh/uv from mise-versions.jdx.dev (error sending request: client error (Connect): Connection reset by peer (os error 104)), and from api.github.com after it: e…` | **counts use**: [it logs the IP address, path and User-Agent of each request for up to 35 days, and makes usage counts of them](https://github.com/jdx/mise/blob/v2026.12.17/settings.toml#L5627-L5632) |
| `github.com` | GitHub downloads | install | `mise WARN  HTTP GET https://github.com/astral-sh/python-build-standalone/releases/download/20261201/cpython-3.15.2+20261201-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz attempt 3 failed after 1.9ms (transient): error sending request; retrying in 2.794299654s` | **takes uploads**: [anyone with an account can push to a repository](https://docs.github.com/en/get-started/using-git/pushing-commits-to-a-remote-repository) |
| `release-assets.githubusercontent.com` | GitHub downloads | install | `core:python@3.15.2: error sending request: client error (Connect): Connection reset by peer (os error 104)` |  |
| `tuf-repo-cdn.sigstore.dev` | toolchain downloads | install | `mise ERROR Failed to install aqua:astral-sh/uv@0.13.7: GitHub artifact attestations verification failed: Verification failed: Workflow verification failed: expected 'astral-sh/uv/.github/workflows/release.yml', found certificate identity: "https://dotcom.releases.github.com"; Trust root error: TUF t…` |  |
| `ghcr.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: ghcr.io/astral-sh/uv:0.13.7-python3.15-trixie-slim: failed to resolve source metadata for ghcr.io/astral-sh/uv:0.13.7-python3.15-trixie-slim: failed to do request: Head "https://ghcr.io/v2/astral-sh/uv/manifests/0.13.7-python3.15-trixie-slim": read tcp 100.96…` | **takes uploads**: [anyone with an account can push an image](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry) |
| `registry-1.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: python:3.15.2-slim-trixie: failed to resolve source metadata for docker.io/library/python:3.15.2-slim-trixie: failed to do request: Head "https://registry-1.docker.io/v2/library/python/manifests/3.15.2-slim-trixie": read tcp 100.96.0.2:44352->198.18.0.2:443: …` | **takes uploads**: [anyone with an account can push an image](https://docs.docker.com/docker-hub/repos/manage/hub-images/push/) |
| `auth.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: failed to fetch anonymous token: Get "https://auth.docker.io/token": read tcp 100.96.0.2:56444->198.18.0.2:443: read: connection reset by peer` |  |
| `pkg-containers.githubusercontent.com` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: ghcr.io/astral-sh/uv:0.13.7-python3.15-trixie-slim: failed to resolve source metadata for ghcr.io/astral-sh/uv:0.13.7-python3.15-trixie-slim: failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://pkg-containers.githubusercontent.com/…` |  |
| `production.cloudfront.docker.com` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: python:3.15.2-slim-trixie: failed to resolve source metadata for docker.io/library/python:3.15.2-slim-trixie: failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://production.cloudfront.docker.com/registry-v2/docker/registry/v2/blobs…` |  |

No name was refused in the last run.

- mise fetches every tool this project needs, so its image has to hold nothing more.
- mise asks `api.github.com` for what `mise-versions.jdx.dev` does not answer. It is not needed while the latter is on the list, and it takes only 60 requests an hour from an address without a login.
- `tuf-repo-cdn.sigstore.dev` holds the keys mise checks the signature of uv with. Without them it does not install uv.

## Rust

[brave/brave-search-cli](https://github.com/brave/brave-search-cli/tree/67e0b17f9d69b7ba4e0f42eedaa28025f836fe9b) at `67e0b17f9d69b7ba4e0f42eedaa28025f836fe9b`, run on 2026-12-26 in a VM with 2 processors and 4096 MiB, with smolvm 1.45.0 on x64 and image `sha256:f625d191d8c0db2d305caef5a53aa2b39d2495c7fc4ea2638d0df5ec44f0bfa4`.

- install: `mise use --global conda:gcc@16.2.0 conda:binutils@2.46.1 && mise install && cargo fetch --locked`
- test: `cargo test --locked`
- build: `docker build .`

| Address | Class | Fails without it | What the step then says | Marks |
| --- | --- | --- | --- | --- |
| `static.crates.io` | registries and their file hosts | install | `error: failed to download from 'https://static.crates.io/crates/windows_x86_64_gnullvm/0.52.6/download'` | **counts use**: [the download counts of crates are made from its logs](https://blog.rust-lang.org/2024/03/11/crates-io-download-changes/) |
| `index.crates.io` | registries and their file hosts | install | `[35] SSL connect error (Recv failure: Connection reset by peer)` |  |
| `conda.anaconda.org` | toolchain downloads | install | `conda:gcc@16.2.0: failed to list versions for 'gcc': error sending request for url (https://conda.anaconda.org/conda-forge/noarch/repodata_shards.msgpack.zst)` | **counts use**: [counts of the downloads of each package are published by the hour](https://github.com/anaconda/anaconda-package-data) |
| `mise-versions.jdx.dev` | toolchain downloads | install | `mise ERROR Failed to install core:rust@stable: failed to read GitHub releases of rust-lang/rust from mise-versions.jdx.dev (error sending request: client error (Connect): Connection reset by peer (os error 104)), and from api.github.com after it: error sending request: client error (Connect): Connec…` | **counts use**: [it logs the IP address, path and User-Agent of each request for up to 35 days, and makes usage counts of them](https://github.com/jdx/mise/blob/v2026.12.17/settings.toml#L5627-L5632) |
| `sh.rustup.rs` | toolchain downloads | install | `mise WARN  HTTP GET https://sh.rustup.rs/ attempt 3 failed after 1.7ms (transient): error sending request; retrying in 3.020632139s` |  |
| `static.rust-lang.org` | toolchain downloads | install | `mise ERROR Failed to install core:rust@stable: ~/.cache/mise/rust/rustup-init exited with non-zero status: exit code 1; last stderr: error: command failed: downloader https://static.rust-lang.org/rustup/dist/x86_64-unknown-linux-gnu/rustup-init /tmp/tmp.hWXTXAIzwb/rustup-init x86_64-unknown-linux-gn…` |  |
| `registry-1.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: rust:1-slim@sha256:f47a8de237dcbb0b0ce1099901e60a89728e3d51f24e664b40e947171538ade7: failed to resolve source metadata for docker.io/library/rust:1-slim@sha256:f47a8de237dcbb0b0ce1099901e60a89728e3d51f24e664b40e947171538ade7: failed to do request: Head "https…` | **takes uploads**: [anyone with an account can push an image](https://docs.docker.com/docker-hub/repos/manage/hub-images/push/) |
| `auth.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: failed to fetch anonymous token: Get "https://auth.docker.io/token": read tcp 100.96.0.2:39998->198.18.0.2:443: read: connection reset by peer` |  |
| `production.cloudfront.docker.com` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: rust:1-slim@sha256:f47a8de237dcbb0b0ce1099901e60a89728e3d51f24e664b40e947171538ade7: failed to resolve source metadata for docker.io/library/rust:1-slim@sha256:f47a8de237dcbb0b0ce1099901e60a89728e3d51f24e664b40e947171538ade7: failed to copy: httpReadSeeker: f…` |  |
| `deb.debian.org` | Debian and Ubuntu packages | build | `8.340 W: Failed to fetch http://deb.debian.org/debian-security/dists/trixie-security/InRelease  Connection failed [IP: 198.18.0.2 80]` |  |

No name was refused in the last run.

- Rust needs a C compiler to link, and the image has none: without one, `cargo test` says ``linker `cc` not found``. mise fetches one from `conda.anaconda.org`. `conda:gcc` alone links, but gives no `ar`, which a crate with C code such as `ring` needs, so `conda:binutils` is there too.
- mise fetches every tool this project needs. A project that does without `conda.anaconda.org` needs an image of its own that holds Debian's `gcc` and `libc6-dev`. Measured by hand on 2026-12-26: with those two added to this image, all of its tests passed.
- The project asks for Rust's `stable`, so the version installed changes with time.
- `deb.debian.org` is asked over plain HTTP, on port 80.

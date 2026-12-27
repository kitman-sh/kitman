<!-- Written by scripts/project-type-hosts.ts from the files in project-types/. Do not edit it. -->

# Which addresses does each type of project need?

Each project below was installed, tested and, where it has a Dockerfile, built in Kitman's default Environment image, with every address refused but the ones listed for it.

| Type | Install | Test | Build | Addresses |
| --- | --- | --- | --- | --- |
| Bun | passes, 16 s | passes, 11 s | passes, 88 s | `registry.npmjs.org` (uploads), `mise-versions.jdx.dev` (counts use), `github.com` (uploads), `release-assets.githubusercontent.com`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com` |
| Docker Compose with Postgres and Redis | passes, 20 s | passes, 18 s | passes, 294 s | `registry.npmjs.org` (uploads), `rubygems.org` (uploads, counts use), `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com`, `deb.debian.org`, `deb.nodesource.com`, `registry.yarnpkg.com` (uploads) |
| .NET | passes, 19 s | passes, 8 s | passes, 50 s | `builds.dotnet.microsoft.com`, `dot.net`, `api.nuget.org` (counts use), `mcr.microsoft.com`, `*.data.mcr.microsoft.com` |
| Go | passes, 7 s | passes, 47 s | passes, 63 s | `proxy.golang.org` (counts use), `mise-versions.jdx.dev` (counts use), `dl.google.com`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com` |
| Java with Gradle | passes, 69 s | passes, 45 s | passes, 42 s | `repo.maven.apache.org`, `mise-java.jdx.dev`, `github.com` (uploads), `release-assets.githubusercontent.com`, `services.gradle.org`, `plugins.gradle.org` (uploads), `plugins-artifacts.gradle.org`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com` |
| Java with Maven | passes, 36 s | passes, 34 s | passes, 97 s | `repo.maven.apache.org`, `mise-java.jdx.dev`, `github.com` (uploads), `release-assets.githubusercontent.com`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com` |
| Node with npm | passes, 11 s | passes, 40 s | passes, 27 s | `registry.npmjs.org` (uploads), `nodejs.org`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com` |
| Node with pnpm | passes, 13 s | passes, 4 s | passes, 111 s | `registry.npmjs.org` (uploads), `mise-versions.jdx.dev` (counts use), `nodejs.org`, `github.com` (uploads), `release-assets.githubusercontent.com`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com` |
| Nuxt with browser tests (Playwright) | passes, 14 s | passes, 69 s | passes, 40 s | `registry.npmjs.org` (uploads), `nodejs.org`, `mcr.microsoft.com`, `*.data.mcr.microsoft.com`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com` |
| PHP with Composer | passes, 25 s | passes, 7 s | passes, 253 s | `conda.anaconda.org` (counts use), `getcomposer.org`, `api.github.com` (uploads), `codeload.github.com`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com`, `deb.debian.org` |
| Python with pip and compiled packages | passes, 26 s | passes, 2 s | passes, 89 s | `pypi.org`, `files.pythonhosted.org` (counts use), `mise-versions.jdx.dev` (counts use), `github.com` (uploads), `release-assets.githubusercontent.com`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com`, `deb.debian.org` |
| Python with uv | passes, 9 s | passes, 3 s | passes, 178 s | `pypi.org`, `files.pythonhosted.org` (counts use), `mise-versions.jdx.dev` (counts use), `github.com` (uploads), `release-assets.githubusercontent.com`, `tuf-repo-cdn.sigstore.dev`, `ghcr.io` (uploads), `registry-1.docker.io` (uploads), `auth.docker.io`, `pkg-containers.githubusercontent.com`, `production.cloudfront.docker.com` |
| Ruby on Rails | passes, 100 s | passes, 11 s | passes, 386 s | `rubygems.org` (uploads, counts use), `index.rubygems.org`, `conda.anaconda.org` (counts use), `mise-versions.jdx.dev` (counts use), `github.com` (uploads), `release-assets.githubusercontent.com`, `tuf-repo-cdn.sigstore.dev`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com`, `deb.debian.org` |
| Rust | passes, 41 s | passes, 233 s | passes, 89 s | `static.crates.io` (counts use), `index.crates.io`, `conda.anaconda.org` (counts use), `mise-versions.jdx.dev` (counts use), `sh.rustup.rs`, `static.rust-lang.org`, `registry-1.docker.io` (uploads), `auth.docker.io`, `production.cloudfront.docker.com`, `deb.debian.org` |

## How an address got here

`bun scripts/project-type-hosts.ts <type>` repeats all of it for one type, and writes its file in [`project-types`](project-types) and this page. The types are the names of those files. It needs KVM, Docker and a systemd user manager, and took 10 to 20 minutes for most of these, and up to an hour or more for Rust, Rails and Compose.

1. A VM starts with `PackageRegistryHosts` as its list. When a step fails, the names it was refused are added and it runs again. A name that has no class yet is never opened: the script stops and asks for one.
2. For each address reached or added, a fresh VM runs every step without it. If they do as well as before, it is dropped for good; an address that takes uploads is tried first. If one fails and the address was refused in it, the address stays, with that step and what it said. A step that cannot pass even with all it asks for keeps each address it was refused, so that the reason given for it is not a refusal. A step that is not done in 20 minutes has failed.
3. A last fresh VM runs with only the addresses that stayed. Its results are the ones here.

The VM's names resolve inside it, and Kitman's Egress decides each connection by the name it carries.

## What this does not show

- The checkout comes from the machine, so a repository's own host is not in a list.
- One project stands for its type. Another can need more, such as one whose packages download files as they install.
- A download host can depend on where and when it is asked: Docker Hub and GitHub may name another one.
- Where two addresses can stand in for each other, only one is listed. The other was refused without harm.
- The times are from one run on a machine that did other work too.
- An address without a mark for uploads was not proven to refuse them. The marks name what is documented, and so do those for counting use.
- Usage data: these addresses are never opened, and a step that reaches for one is listed as refused: `dc.services.visualstudio.com`, `packagist.org`, `telemetry.nuxt.com`, `bun.report`. A type that lists none did not reach for one in its last run; that does not show that its tools never would.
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

## Docker Compose with Postgres and Redis

[nickjj/docker-rails-example](https://github.com/nickjj/docker-rails-example/tree/a9ea6ed6a27c78168b9fb3d2e85609e69bc34262) at `a9ea6ed6a27c78168b9fb3d2e85609e69bc34262`, run on 2026-12-27 in a VM with 2 processors and 4096 MiB, with smolvm 1.45.0 on x64 and image `sha256:f625d191d8c0db2d305caef5a53aa2b39d2495c7fc4ea2638d0df5ec44f0bfa4`.

- install: `cp .env.example .env && docker compose pull postgres redis`
- build: `docker compose build`
- test: `docker compose up --detach postgres redis && timeout 120 bash -c 'until docker compose exec -T postgres pg_isready --host localhost; do sleep 1; done' && docker compose run --rm --no-TTY --env RAILS_ENV=test js bash -c 'yarn build && yarn build:css && rails db:test:prepare test'`

| Address | Class | Fails without it | What the step then says | Marks |
| --- | --- | --- | --- | --- |
| `registry.npmjs.org` | registries and their file hosts | build | `#15 1.119 Error: Error when performing the request to https://registry.npmjs.org/yarn/latest; for troubleshooting help, see https://github.com/nodejs/corepack#troubleshooting` | **takes uploads**: [anyone with an account can publish a package](https://docs.npmjs.com/creating-and-publishing-unscoped-public-packages) |
| `rubygems.org` | registries and their file hosts | build | `#13 470.8 Retrying download gem from https://rubygems.org/ due to error (4/4): Gem::RemoteFetcher::FetchError Errno::ECONNRESET: Connection reset by peer - SSL_connect (https://rubygems.org/gems/web-console-4.3.0.gem)` | **takes uploads**: [anyone with an account can push a gem](https://guides.rubygems.org/publishing/); **counts use**: [the download counts of gems are made from its logs](https://github.com/rubygems/rubygems.org/blob/44ea8e9a44e72d98790e63ab2b453308bd3317cd/app/jobs/fastly_log_processor.rb) |
| `registry-1.docker.io` | Docker Hub and other public image registries | install | `Error response from daemon: failed to resolve reference "docker.io/library/postgres:19.0-trixie": failed to do request: Head "https://registry-1.docker.io/v2/library/postgres/manifests/19.0-trixie": read tcp 100.96.0.2:50246->198.18.0.2:443: read: connection reset by peer` | **takes uploads**: [anyone with an account can push an image](https://docs.docker.com/docker-hub/repos/manage/hub-images/push/) |
| `auth.docker.io` | Docker Hub and other public image registries | install | `Error response from daemon: failed to resolve reference "docker.io/library/postgres:19.0-trixie": failed to authorize: failed to fetch anonymous token: Get "https://auth.docker.io/token": read tcp 100.96.0.2:33498->198.18.0.2:443: read: connection reset by peer` |  |
| `production.cloudfront.docker.com` | Docker Hub and other public image registries | install | `failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://production.cloudfront.docker.com/registry-v2/docker/registry/v2/blobs/sha256/aa/aaedd39cfb96d19ad2b279709e36360b25a6e1fd6251e65979eb71d3e96dd021/data": read tcp 100.96.0.2:36098->198.18.0.2:443: read: connection reset by…` |  |
| `deb.debian.org` | Debian and Ubuntu packages | build | `9.011 W: Failed to fetch http://deb.debian.org/debian-security/dists/trixie-security/InRelease  Connection failed [IP: 198.18.0.2 80]` |  |
| `deb.nodesource.com` | toolchain downloads | build | `target web: failed to solve: process "/bin/sh -c bash -c \"set -o pipefail && apt-get update   && apt-get install -y --no-install-recommends build-essential curl git libpq-dev libyaml-dev   && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key -o /etc/apt/keyrings/nodesource.asc   …` |  |
| `registry.yarnpkg.com` | registries and their file hosts | build | `#15 1.280 Error: Error when performing the request to https://registry.yarnpkg.com/yarn/-/yarn-1.22.22.tgz; for troubleshooting help, see https://github.com/nodejs/corepack#troubleshooting` | **takes uploads**: [it is another name of npm's registry, where anyone with an account can publish a package](https://yarnpkg.com/getting-started/qa) |

Refused in the last run, which the steps did without: `index.rubygems.org` in build.

- The image holds Docker Compose, so a project that runs its services with it needs nothing more of the image. The build comes before the test, which runs in a container of the project beside Postgres and Redis, and asks both.
- Postgres and Redis need only the three addresses of Docker Hub. The others are what this project's own image is built from: Debian, Node.js, Yarn and gems, as it is a Rails project.
- `deb.debian.org` is asked over plain HTTP, on port 80.

## .NET

[sanjusss/aliyun-ddns](https://github.com/sanjusss/aliyun-ddns/tree/a738b580fe6edab78c659d5cc9c19f7ddc2781f7) at `a738b580fe6edab78c659d5cc9c19f7ddc2781f7`, run on 2026-12-27 in a VM with 2 processors and 4096 MiB, with smolvm 1.45.0 on x64 and image `sha256:f625d191d8c0db2d305caef5a53aa2b39d2495c7fc4ea2638d0df5ec44f0bfa4`.

- install: `export DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 && mise install && dotnet restore aliyun-ddns.sln --locked-mode`
- test: `export DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 && dotnet test aliyun-ddns.sln --no-restore`
- build: `docker build .`

| Address | Class | Fails without it | What the step then says | Marks |
| --- | --- | --- | --- | --- |
| `builds.dotnet.microsoft.com` | toolchain downloads | install | `mise WARN  HTTP GET https://builds.dotnet.microsoft.com/dotnet/release-metadata/releases-index.json attempt 3 failed after 2.3ms (transient): error sending request; retrying in 3.621608823s` |  |
| `dot.net` | toolchain downloads | install | `mise WARN  HTTP GET https://dot.net/v1/dotnet-install.sh attempt 3 failed after 2.3ms (transient): error sending request; retrying in 3.432684634s` |  |
| `api.nuget.org` | registries and their file hosts | install | `/home/kitman/project/src/AliyunDdns/AliyunDdns.csproj : error NU1301: Unable to load the service index for source https://api.nuget.org/v3/index.json. [/home/kitman/project/aliyun-ddns.sln]` | **counts use**: [the download counts of packages are made from its logs, with the client of each download](https://github.com/NuGet/NuGetGallery/blob/e7340a6efd1b81e20fbd6d1406575009b6685d80/src/Stats.AzureCdnLogs.Common/PackageStatistics.cs) |
| `mcr.microsoft.com` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: mcr.microsoft.com/dotnet/sdk:10.0: failed to resolve source metadata for mcr.microsoft.com/dotnet/sdk:10.0: failed to do request: Head "https://mcr.microsoft.com/v2/dotnet/sdk/manifests/10.0": read tcp 100.96.0.2:55352->198.18.0.2:443: read: connection reset …` |  |
| `*.data.mcr.microsoft.com` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: mcr.microsoft.com/dotnet/runtime:10.0: failed to resolve source metadata for mcr.microsoft.com/dotnet/runtime:10.0: failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://westeurope.data.mcr.microsoft.com/42012bb2682a4d76ba7fa17a9d9a9…` | wildcard: the image layers come from a host per region, and [Microsoft asks for the wildcard](https://github.com/microsoft/ContainerRegistry/blob/eb98065e3b860d9cc87c6ab8613fc13662d07557/docs/client-firewall-rules.md) |

Refused in the last run, which the steps did without: `mise-versions.jdx.dev` in install, `ci.dot.net` in install, `crl3.digicert.com` in install, `ts-crl.ws.symantec.com` in install, `ocsp.digicert.com` in install, `s.symcb.com` in install, `crl4.digicert.com` in install, `s.symcd.com` in install, `ts-ocsp.ws.symantec.com` in install, `dc.services.visualstudio.com` in test (**usage data**), `crl3.digicert.com` in build, `ocsp.digicert.com` in build, `ts-crl.ws.symantec.com` in build, `s.symcb.com` in build, `s.symcd.com` in build, `ts-ocsp.ws.symantec.com` in build, `crl4.digicert.com` in build, `dc.services.visualstudio.com` in build (**usage data**).

- mise fetches .NET, but not the ICU library it needs for languages and cultures, which the image does not have: without it `dotnet` stops with `Couldn't find a valid ICU package installed on the system`. The commands set `DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1`, with which .NET does without it.
- A project that needs cultures needs an image of its own that holds Debian's `libicu76`. Measured by hand on 2026-12-26: with that added to this image, all of its tests passed without the variable.
- `dc.services.visualstudio.com` gets the usage data of the `dotnet` command, which [`DOTNET_CLI_TELEMETRY_OPTOUT=1` turns off](https://learn.microsoft.com/en-us/dotnet/core/tools/telemetry).
- The refused names of DigiCert and Symantec are those of certificate authorities, and `ci.dot.net` is a second place .NET's install script looks. The steps pass without them.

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

## Java with Gradle

[huseynovvusal/spring-blog-api](https://github.com/huseynovvusal/spring-blog-api/tree/840d997872d5eeb9e60f1904fac6f11da8032822) at `840d997872d5eeb9e60f1904fac6f11da8032822`, run on 2026-12-27 in a VM with 2 processors and 4096 MiB, with smolvm 1.45.0 on x64 and image `sha256:f625d191d8c0db2d305caef5a53aa2b39d2495c7fc4ea2638d0df5ec44f0bfa4`.

- install: `mise use --global java@24.0.2+12 && ./gradlew --no-daemon testClasses`
- test: `./gradlew --no-daemon test`
- build: `./gradlew --no-daemon bootJar && docker build .`

| Address | Class | Fails without it | What the step then says | Marks |
| --- | --- | --- | --- | --- |
| `repo.maven.apache.org` | registries and their file hosts | install | `> Could not GET 'https://repo.maven.apache.org/maven2/org/springframework/spring-core/6.2.9/spring-core-6.2.9.pom'.` |  |
| `mise-java.jdx.dev` | toolchain downloads | install | `mise WARN  HTTP GET https://mise-java.jdx.dev/jvm/ga/linux/x86_64.json attempt 3 failed after 1.7ms (transient): error sending request; retrying in 2.363497478s` |  |
| `github.com` | GitHub downloads | install | `mise WARN  HTTP GET https://github.com/adoptium/temurin24-binaries/releases/download/jdk-24.0.2%2B12/OpenJDK24U-jdk_x64_linux_hotspot_24.0.2_12.tar.gz attempt 3 failed after 1.8ms (transient): error sending request; retrying in 3.960183213s` | **takes uploads**: [anyone with an account can push to a repository](https://docs.github.com/en/get-started/using-git/pushing-commits-to-a-remote-repository) |
| `release-assets.githubusercontent.com` | GitHub downloads | install | `mise ERROR Failed to install core:java@24.0.2+12: error sending request: client error (Connect): Connection reset by peer (os error 104)` |  |
| `services.gradle.org` | toolchain downloads | install | `Exception in thread "main" javax.net.ssl.SSLHandshakeException: Remote host terminated the handshake` |  |
| `plugins.gradle.org` | registries and their file hosts | install | `- Plugin Repositories (could not resolve plugin artifact 'com.diffplug.spotless:com.diffplug.spotless.gradle.plugin:7.0.2')` | **takes uploads**: [anyone with an account can publish a plugin](https://docs.gradle.org/current/userguide/publishing_gradle_plugins.html) |
| `plugins-artifacts.gradle.org` | registries and their file hosts | install | `> Could not GET 'https://plugins-artifacts.gradle.org/io.spring.gradle/dependency-management-plugin/1.1.7/81ee731e7bd892ec1943212180a684d65ac7d37dbd3e43e5c833240ae41738ac/dependency-management-plugin-1.1.7.pom'.` |  |
| `registry-1.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: eclipse-temurin:24-jre: failed to resolve source metadata for docker.io/library/eclipse-temurin:24-jre: failed to do request: Head "https://registry-1.docker.io/v2/library/eclipse-temurin/manifests/24-jre": read tcp 100.96.0.2:52472->198.18.0.2:443: read: con…` | **takes uploads**: [anyone with an account can push an image](https://docs.docker.com/docker-hub/repos/manage/hub-images/push/) |
| `auth.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: failed to fetch anonymous token: Get "https://auth.docker.io/token": read tcp 100.96.0.2:43070->198.18.0.2:443: read: connection reset by peer` |  |
| `production.cloudfront.docker.com` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: eclipse-temurin:24-jre: failed to resolve source metadata for docker.io/library/eclipse-temurin:24-jre: failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://production.cloudfront.docker.com/registry-v2/docker/registry/v2/blobs/sha25…` |  |

No name was refused in the last run.

- mise fetches every tool this project needs, so its image has to hold nothing more. The project's `gradlew` asks `services.gradle.org` for Gradle, which sends it on to GitHub's releases.
- `plugins.gradle.org` sends some downloads on to `plugins-artifacts.gradle.org`. A project whose build names no plugin from there may need neither.

## Java with Maven

[murraco/spring-boot-jwt](https://github.com/murraco/spring-boot-jwt/tree/1777455a50bd70c906f68620276230c8c3b66aac) at `1777455a50bd70c906f68620276230c8c3b66aac`, run on 2026-12-27 in a VM with 2 processors and 4096 MiB, with smolvm 1.45.0 on x64 and image `sha256:f625d191d8c0db2d305caef5a53aa2b39d2495c7fc4ea2638d0df5ec44f0bfa4`.

- install: `mise use --global java@17.0.21.1+2 && ./mvnw --batch-mode --no-transfer-progress dependency:go-offline`
- test: `./mvnw --batch-mode --no-transfer-progress test`
- build: `docker build .`

| Address | Class | Fails without it | What the step then says | Marks |
| --- | --- | --- | --- | --- |
| `repo.maven.apache.org` | registries and their file hosts | install | `curl: Failed to fetch https://repo.maven.apache.org/maven2/org/apache/maven/apache-maven/3.10.3/apache-maven-3.10.3-bin.tar.gz` |  |
| `mise-java.jdx.dev` | toolchain downloads | install | `mise WARN  HTTP GET https://mise-java.jdx.dev/jvm/ga/linux/x86_64.json attempt 3 failed after 1.8ms (transient): error sending request; retrying in 2.375146027s` |  |
| `github.com` | GitHub downloads | install | `mise WARN  HTTP GET https://github.com/adoptium/temurin17-binaries/releases/download/jdk-17.0.21.1%2B2/OpenJDK17U-jdk_x64_linux_hotspot_17.0.21.1_2.tar.gz attempt 3 failed after 2.6ms (transient): error sending request; retrying in 3.063549522s` | **takes uploads**: [anyone with an account can push to a repository](https://docs.github.com/en/get-started/using-git/pushing-commits-to-a-remote-repository) |
| `release-assets.githubusercontent.com` | GitHub downloads | install | `mise ERROR Failed to install core:java@17.0.21.1+2: error sending request: client error (Connect): Connection reset by peer (os error 104)` |  |
| `registry-1.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: eclipse-temurin:17-jre: failed to resolve source metadata for docker.io/library/eclipse-temurin:17-jre: failed to do request: Head "https://registry-1.docker.io/v2/library/eclipse-temurin/manifests/17-jre": read tcp 100.96.0.2:55242->198.18.0.2:443: read: con…` | **takes uploads**: [anyone with an account can push an image](https://docs.docker.com/docker-hub/repos/manage/hub-images/push/) |
| `auth.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: failed to fetch anonymous token: Get "https://auth.docker.io/token": read tcp 100.96.0.2:54344->198.18.0.2:443: read: connection reset by peer` |  |
| `production.cloudfront.docker.com` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: maven:3.9-eclipse-temurin-17: failed to resolve source metadata for docker.io/library/maven:3.9-eclipse-temurin-17: failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://production.cloudfront.docker.com/registry-v2/docker/registry/v2…` |  |

Refused in the last run, which the steps did without: `repo1.maven.org` in install, `oss.sonatype.org` in install, `repo.gradle.org` in install, `s3.amazonaws.com` in install, `maven.pkg.github.com` in install, `red-gate.pkgs.visualstudio.com` in install, `repository.jboss.org` in install, `repo.spring.io` in install, `repo.eclipse.org` in install, `repo.spring.io` in build.

- mise fetches every tool this project needs, so its image has to hold nothing more. The project's `mvnw` fetches Maven itself from `repo.maven.apache.org`.
- `dependency:go-offline` also asks the repositories that packages name in their own `pom.xml`, such as `repo.spring.io` and `maven.pkg.github.com`. It does without them, as all this project needs is on Maven Central.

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

## PHP with Composer

[JustSteveKing/kit](https://github.com/JustSteveKing/kit/tree/04fca8f44aa6317cc3533f0bf6edd2bbb94daf47) at `04fca8f44aa6317cc3533f0bf6edd2bbb94daf47`, run on 2026-12-27 in a VM with 2 processors and 4096 MiB, with smolvm 1.45.0 on x64 and image `sha256:f625d191d8c0db2d305caef5a53aa2b39d2495c7fc4ea2638d0df5ec44f0bfa4`.

- install: `mise use --global conda:php@8.5.14 && curl -fsSLo ~/composer.phar https://getcomposer.org/download/2.11.4/composer.phar && cp .env.example .env && php ~/composer.phar install --no-interaction --no-progress && php artisan key:generate`
- test: `php artisan test`
- build: `docker build .`

| Address | Class | Fails without it | What the step then says | Marks |
| --- | --- | --- | --- | --- |
| `conda.anaconda.org` | toolchain downloads | install | `mise ERROR Failed to install conda:php@8.5.14: failed to list versions for 'php': error sending request for url (https://conda.anaconda.org/conda-forge/linux-64/repodata_shards.msgpack.zst)` | **counts use**: [counts of the downloads of each package are published by the hour](https://github.com/anaconda/anaconda-package-data) |
| `getcomposer.org` | toolchain downloads | install | `curl: (35) Recv failure: Connection reset by peer` |  |
| `api.github.com` | GitHub downloads | install | `Failed to download readalizer/readalizer from dist: curl error 35 while downloading https://api.github.com/repos/readalizer/readalizer/zipball/a14f98402b100ee63924de5d2deea4b6b04b0d9d: Recv failure: Connection reset by peer` | **takes uploads**: [anyone with an account can write files, gists and issues](https://docs.github.com/en/rest/gists/gists) |
| `codeload.github.com` | GitHub downloads | install | `Failed to download pestphp/pest-plugin-type-coverage from dist: curl error 35 while downloading https://codeload.github.com/pestphp/pest-plugin-type-coverage/legacy.zip/f485d40ec4e2081f9d3456c00f2c008f145d7896: Recv failure: Connection reset by peer` |  |
| `registry-1.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: failed to resolve source metadata for docker.io/docker/dockerfile:1: failed to do request: Head "https://registry-1.docker.io/v2/docker/dockerfile/manifests/1": read tcp 100.96.0.2:56378->198.18.0.2:443: read: connection reset by peer` | **takes uploads**: [anyone with an account can push an image](https://docs.docker.com/docker-hub/repos/manage/hub-images/push/) |
| `auth.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: failed to fetch anonymous token: Get "https://auth.docker.io/token": read tcp 100.96.0.2:34578->198.18.0.2:443: read: connection reset by peer` |  |
| `production.cloudfront.docker.com` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: failed to resolve source metadata for docker.io/docker/dockerfile:1: failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://production.cloudfront.docker.com/registry-v2/docker/registry/v2/blobs/sha256/9f/9f6532f13aff6f7b95b5a64912de3a…` |  |
| `deb.debian.org` | Debian and Ubuntu packages | build | `#10 10.89 W: Failed to fetch http://deb.debian.org/debian-security/dists/trixie-security/InRelease  Connection failed [IP: 198.18.0.2 80]` |  |

Refused in the last run, which the steps did without: `repo.packagist.org` in install, `packagist.org` in install (**usage data**), `pecl.php.net` in build, `packagist.org` in build (**usage data**).

- `mise use php` cannot install PHP here: it compiles PHP from source, and the image has neither `autoconf` nor a C compiler. mise fetches a compiled PHP from `conda.anaconda.org` instead, with the extensions this project needs. mise's list of tools has no Composer, so the install step fetches it from `getcomposer.org`.
- A project that does without `conda.anaconda.org` needs an image of its own that holds PHP with its extensions, and Composer. Measured by hand on 2026-12-27 with [another project](https://github.com/Grazulex/laravel-api-kit/tree/4f98344f94bbf30774f797428eb67cdd25205eba), for PHP 8.4: with Debian's `php-cli`, `php-curl`, `php-mbstring`, `php-xml`, `php-sqlite3`, `php-zip`, `unzip` and `composer` added to this image, all of its tests passed.
- mise can also fetch Composer from GitHub's releases, but then asks `api.github.com`, which takes only 60 requests an hour from an address without a login. That ran out while this was measured. Composer's own downloads from `api.github.com` did not count towards it.
- `repo.packagist.org` is not needed to install what `composer.lock` names. Measured by hand on 2026-12-27: `composer require` failed when it could not reach it, so a change that adds or updates a package needs it.
- `packagist.org` is told [which packages were installed](https://getcomposer.org/doc/05-repositories.md#notify-batch), and also answers which have known security holes. The steps pass without it.
- `deb.debian.org` is asked over plain HTTP, on port 80.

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

## Ruby on Rails

[royalpriest/helpdesk](https://github.com/royalpriest/helpdesk/tree/0aa88a11d04567b244aefa0aea95a4f8a0859c4d) at `0aa88a11d04567b244aefa0aea95a4f8a0859c4d`, run on 2026-12-27 in a VM with 2 processors and 4096 MiB, with smolvm 1.45.0 on x64 and image `sha256:f625d191d8c0db2d305caef5a53aa2b39d2495c7fc4ea2638d0df5ec44f0bfa4`.

- install: `mise use --global conda:gcc@16.2.0 conda:binutils@2.46.1 conda:make@4.4.1 && mise install && bundle install`
- test: `bin/rails db:test:prepare test`
- build: `docker build .`

| Address | Class | Fails without it | What the step then says | Marks |
| --- | --- | --- | --- | --- |
| `rubygems.org` | registries and their file hosts | install | `Retrying download gem from https://rubygems.org/ due to error (4/4): Gem::RemoteFetcher::FetchError Errno::ECONNRESET: Connection reset by peer - SSL_connect (https://rubygems.org/gems/sqlite3-2.10.2-x86_64-linux-gnu.gem)` | **takes uploads**: [anyone with an account can push a gem](https://guides.rubygems.org/publishing/); **counts use**: [the download counts of gems are made from its logs](https://github.com/rubygems/rubygems.org/blob/44ea8e9a44e72d98790e63ab2b453308bd3317cd/app/jobs/fastly_log_processor.rb) |
| `index.rubygems.org` | registries and their file hosts | install | `failed: it did not end in 20 minutes` |  |
| `conda.anaconda.org` | toolchain downloads | install | `conda:make@4.4.1: failed to list versions for 'make': error sending request for url (https://conda.anaconda.org/conda-forge/linux-64/repodata_shards.msgpack.zst)` | **counts use**: [counts of the downloads of each package are published by the hour](https://github.com/anaconda/anaconda-package-data) |
| `mise-versions.jdx.dev` | toolchain downloads | install | `mise WARN  failed to get latest ruby-build version: failed to read GitHub release rbenv/ruby-build@latest from mise-versions.jdx.dev (error sending request: client error (Connect): Connection reset by peer (os error 104)), and from api.github.com after it` | **counts use**: [it logs the IP address, path and User-Agent of each request for up to 35 days, and makes usage counts of them](https://github.com/jdx/mise/blob/v2026.12.17/settings.toml#L5627-L5632) |
| `github.com` | GitHub downloads | install | `mise WARN  HTTP GET https://github.com/jdx/ruby/releases/download/3.3.14-1/ruby-3.3.14.x86_64_linux.tar.gz attempt 3 failed after 2.1ms (transient): error sending request; retrying in 3.603537021s` | **takes uploads**: [anyone with an account can push to a repository](https://docs.github.com/en/get-started/using-git/pushing-commits-to-a-remote-repository) |
| `release-assets.githubusercontent.com` | GitHub downloads | install | `mise ERROR Failed to install core:ruby@3.3: error sending request: client error (Connect): Connection reset by peer (os error 104)` |  |
| `tuf-repo-cdn.sigstore.dev` | toolchain downloads | install | `mise ERROR Failed to install core:ruby@3.3: GitHub artifact attestations verification failed for ruby@3.3.14: Trust root error: Trust root error: TUF transport error: TUF repository load failed: transport error: GET https://tuf-repo-cdn.sigstore.dev/17.root.json failed: error sending request for url…` |  |
| `registry-1.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: failed to resolve source metadata for docker.io/docker/dockerfile:1: failed to do request: Head "https://registry-1.docker.io/v2/docker/dockerfile/manifests/1": read tcp 100.96.0.2:55288->198.18.0.2:443: read: connection reset by peer` | **takes uploads**: [anyone with an account can push an image](https://docs.docker.com/docker-hub/repos/manage/hub-images/push/) |
| `auth.docker.io` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: failed to fetch anonymous token: Get "https://auth.docker.io/token": read tcp 100.96.0.2:51942->198.18.0.2:443: read: connection reset by peer` |  |
| `production.cloudfront.docker.com` | Docker Hub and other public image registries | build | `ERROR: failed to build: failed to solve: failed to resolve source metadata for docker.io/docker/dockerfile:1: failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://production.cloudfront.docker.com/registry-v2/docker/registry/v2/blobs/sha256/9f/9f6532f13aff6f7b95b5a64912de3a…` |  |
| `deb.debian.org` | Debian and Ubuntu packages | build | `8.153 W: Failed to fetch http://deb.debian.org/debian-security/dists/trixie-security/InRelease  Connection failed [IP: 198.18.0.2 80]` |  |

No name was refused in the last run.

- mise fetches a compiled Ruby. Gems with C code, such as `puma` and `bootsnap`, need a C compiler and `make`, and the image has neither, so mise fetches those from `conda.anaconda.org`.
- A project that does without `conda.anaconda.org` needs an image of its own that holds Debian's `gcc`, `g++`, `make` and `libc6-dev`. Measured by hand on 2026-12-27: with those added to this image, all of its tests passed.
- Without `index.rubygems.org`, this project's Bundler does not fail but reads the index of every gem there is, and is not done in 20 minutes.
- The project's browser tests, which `bin/rails test` leaves out, were not run: they need Chrome.
- The project asks for Ruby `3.3`, so the version installed changes with time.
- `deb.debian.org` is asked over plain HTTP, on port 80.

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

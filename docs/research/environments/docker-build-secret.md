# Can a build step in Docker reach a host behind Kitman's certificate?

Yes, if its Dockerfile asks for the certificate. A `docker-buildx` plugin gave every build the certificate as a build
secret, and one mount in the Dockerfile let the step use it. All five build commands and all six clients reached a host
behind a test certificate, and the images scanned held neither the certificate nor the reference.

Kitman's own plugin came after this, in [`environment-builds.ts`](../../../packages/agent-runtime/src/environment/environment-builds.ts).
It names the secret `kitman_ca`, where the prototype tested here said `kitman-ca`, and is in both plugin directories below.

A test CA and a local server stood in for Egress. That these clients accept the certificate Egress makes was not tested.

| Build command                 | Through the plugin? | Reaches the host, if the Dockerfile asks? |
| ----------------------------- | ------------------- | ----------------------------------------- |
| `docker build`                | yes                 | yes                                       |
| `docker buildx build`         | yes                 | yes                                       |
| `docker buildx bake`          | yes, every target   | yes                                       |
| `docker compose build`        | yes                 | yes                                       |
| `docker compose up --build`   | yes                 | yes                                       |

| Client | Reaches the host? | With the [usual line](#what-a-project-must-write) alone?                     |
| ------ | ----------------- | ---------------------------------------------------------------------------- |
| npm    | yes               | with Debian's Node.js; the `node` images also need `NODE_EXTRA_CA_CERTS`     |
| pip    | yes               | yes from 24.2; 24.1.2 needs [the longer form](#where-the-usual-line-fails)   |
| cargo  | yes               | yes                                                                          |
| Go     | yes               | yes                                                                          |
| apt    | yes               | yes, in an image with `ca-certificates`                                      |
| curl   | yes               | yes                                                                          |

## What a project must write

Mount the secret over the system's trust bundle, in each `RUN` step that needs such a host:

```dockerfile
RUN --mount=type=secret,id=kitman-ca,target=/etc/ssl/certs/ca-certificates.crt,mode=0444 \
  curl -fsS https://packages.example.com/
```

For npm in the `node` images, which ignored the system bundle, name the file too:

```dockerfile
RUN --mount=type=secret,id=kitman-ca,target=/etc/ssl/certs/ca-certificates.crt,mode=0444 \
  NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt npm ci
```

- **Without the mount** the plugin does not help: all five commands failed at the host with curl's error 60, and the host
  got no request. A Dockerfile that needs no such host built unchanged with all five.
- **Without the plugin** the mount is skipped, as a secret is [optional by default][mounts]. The step then failed at the test
  host. curl, npm, pip and cargo still reached a public one; for Go and apt the record of that is cut off.
- **`mode=0444`** is for apt, which reads the file as its user `_apt`. With the default mode it failed, and passed once it
  ran as root.

The secret has to hold the public roots and Kitman's certificate together. With the certificate alone, some clients lost
public hosts: curl on Alpine, pip 24.1.2, npm with its `cafile` setting, apt with `CaInfo`, and apt 2.6.2 with the usual
line. With both, no variant tested lost one.

### Where the usual line fails

- `debian:stable-slim` without `ca-certificates`: apt did not trust the host.
- A step that installs `ca-certificates`: it cannot replace a mounted file, and ends with `Device or resource busy`.
- pip 24.1.2, which does not read the system bundle.

There, leave the secret at its own path and name it in each client's variable, but only if it exists:

```dockerfile
RUN --mount=type=secret,id=kitman-ca,mode=0444 \
  ca=/run/secrets/kitman-ca; \
  if [ -f $ca ]; then \
    export CURL_CA_BUNDLE=$ca NODE_EXTRA_CA_CERTS=$ca PIP_CERT=$ca CARGO_HTTP_CAINFO=$ca SSL_CERT_FILE=$ca; \
    echo "Acquire::https::CaInfo \"$ca\";" >/tmp/apt.conf; export APT_CONFIG=/tmp/apt.conf; \
  fi; \
  apt-get update && apt-get install -y --no-install-recommends ca-certificates
```

In one Debian image all six clients reached both the test host and a public one this way, and only the public one without
the plugin. In `debian:stable-slim`, apt reached the test host and then installed `ca-certificates` in the same step. pip
24.1.2 was tried with `PIP_CERT` alone, not with this whole form.

The `if` is needed. A variable that names a missing file broke curl, pip (`PIP_CERT`), cargo and apt (`CaInfo`) for public
hosts too; npm and Go carried on.

## The plugin

A `docker-buildx` in `~/.docker/cli-plugins` starts the image's own buildx. It adds `--secret id=kitman-ca,src=<file>` to
`build`, and `--set *.secrets+=id=kitman-ca,src=<file>` to `bake`, which reaches every target and keeps the project's own
secrets.

The CLI's [source][cli] hands these builds to the first buildx in its plugin directories, and [Compose][compose] looks up the
same plugin and runs its `bake`. `docker bake`, `docker image build`, `docker builder build`, and `docker buildx build` with
`DOCKER_BUILDKIT=0` went through it too, and so did a build on a separate `docker-container` builder.

**Put it in `/usr/local/lib/docker/cli-plugins` instead.** In the home directory it was lost when `DOCKER_CONFIG` or `HOME`
named another directory, and Kitman's own
[pipeline checks](../../../packages/agent-runtime/src/verification-executor.ts) set `DOCKER_CONFIG`. In
`/usr/local/lib/docker/cli-plugins` it was still found in every such build tried.

### What goes past it

| Build                                                               | With the mount                             | Without it    |
| ------------------------------------------------------------------- | ------------------------------------------ | ------------- |
| `DOCKER_BUILDKIT=0` with `docker build` or `docker compose build`   | `the --mount option requires BuildKit`     | curl error 60 |
| Docker's API, `POST /build`, version 1                              | `the --mount option requires BuildKit`     | curl error 60 |
| Docker's API, `POST /build`, version 2 (BuildKit), without a session | `no active sessions`                       | curl error 60 |
| The image's own buildx, called by its path                          | curl error 60                              | not tried     |
| A buildx of the project's own in `~/.docker/cli-plugins`            | curl error 60                              | not tried     |

## What stays in the image

Neither the certificate nor the reference was found. Seven images were scanned by hand: one each of `docker build`,
`docker buildx build`, `docker compose build` and `docker compose up --build`, both targets of a `bake`, and one built
with `--provenance=mode=max`.

- Every layer, config and manifest in `docker save` was searched for the reference, and for the certificate as PEM, as DER
  and by its subject.
- `docker history` and `docker image inspect` were searched for the reference and the certificate's subject only.
- An image made to leak both was caught, and the trust bundle in each image was that of its base image.

By BuildKit's source, the secret is [a mount for that step][mount], and [the empty file left as its mount point][stubs] is
removed afterwards. A step can still copy the secret into the image, as the leaking one did.

A changed certificate does not run a cached step again, as [Docker documents][cache]. So a cached step says nothing about the
current certificate.

## Each client

"Public hosts" are with a secret that holds the certificate alone. Except for pip 24.1.2 and 24.2, which were not run without
a secret, each client was first seen to fail at the test host and reach a public one without it.

| Client | Versions                                                       | What works, beside the usual line                                                                                     | Public hosts                                          |
| ------ | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| npm    | Node.js 20.19.2 (Debian), 22.24.0 and 24.24.0 (`node` images)  | `NODE_EXTRA_CA_CERTS`; `cafile`; in the `node` images `NODE_USE_SYSTEM_CA=1` with the usual line, but not `SSL_CERT_FILE` | lost with `cafile`                                    |
| pip    | 24.1.2, 24.2, 25.1.1, 26.3                                     | `PIP_CERT`, `REQUESTS_CA_BUNDLE`; from 24.2 also `SSL_CERT_FILE`                                                       | lost on 24.1.2 with `PIP_CERT` or `REQUESTS_CA_BUNDLE` |
| cargo  | 1.85.1 (Debian), 1.100.1 (`rust:1-slim`)                       | `CARGO_HTTP_CAINFO`; `SSL_CERT_FILE` on 1.100.1 only                                                                  | kept                                                  |
| Go     | 1.24.4, 1.27.5                                                 | `SSL_CERT_FILE`                                                                                                       | kept                                                  |
| apt    | 2.6.2, 3.0.4                                                   | `Acquire::https::CaInfo`; `SSL_CERT_FILE` on 3.0.4 only                                                               | lost with `CaInfo`; on 2.6.2 also with the usual line |
| curl   | 7.88.1, 8.14.1                                                 | `CURL_CA_BUNDLE`, `SSL_CERT_FILE`                                                                                     | kept on Debian, lost on Alpine 3.22                   |

- **npm**: Node.js documents [`NODE_USE_SYSTEM_CA`][node] from 22.19.0 in the 22 line, so `NODE_EXTRA_CA_CERTS` is the safer
  advice.
- **pip**: its documentation gives the same limit, [system certificates by default since 24.2][pip]. pip 25.1.1 from Debian
  and Alpine refused a host given as an IP address with or without the secret, so it was tested against a name.
- **cargo**: whether the version or the way it was built makes the difference with `SSL_CERT_FILE` is not known.

BuildKit refuses a secret [over 500 KB][limit]. Debian's public roots alone are 222,073 bytes.

## What was run

**By hand**, on 2026-12-25 on x64: every client and build command, in a privileged container of
[Kitman's own image](../../../docker/environment/Dockerfile) with its own Docker. A local HTTPS server acted as the npm, PyPI,
cargo, Go and apt repository. The base images were Debian stable, Alpine 3.22, `node:22`, `node:24`, `node:24-alpine`,
`python:3.14-slim`, `rust:1-slim` and `golang:1.27`, with pip 24.1.2 and 24.2 installed in the Debian one. The digests of the
official images were not recorded. For the build commands, both curl and npm sent the reference.

**In an Environment**, on 2026-12-25 with a draft and on 2026-12-26 with the suite: the five build commands with curl, in
VMs of smolvm 1.45.0.

The draft's VM had Docker Engine and CLI 29.10.2, buildx 0.39.1, Compose 5.8.1 and kernel 6.18.67, and the image built on
2026-12-26 has the same Docker versions. The image does not pin them, and those in the container were not recorded. BuildKit's
version was recorded for the separate builder alone: 0.35.2.

## The repeatable test

`bun run test:environments` covers what Kitman built of this, in [`environments-docker-builds.test.ts`](../../../apps/cli/src/environments-docker-builds.test.ts),
with curl, the plugin the Runner installs, and an Egress that swaps the reference. The base image is made of the
Environment's own files, so the builds need no registry.

- With the mount, each of the five commands reaches the host, which gets the Secret's value. The layers, the rest of the
  archive with `docker image inspect`, and `docker history` of each image hold neither the certificate nor the reference. The
  search has to find the host's answer in a layer, and both in an image that leaks them.
- Without the mount, curl ends with error 60, the host gets nothing, and the output names the mount.
- A build argument with a reference is refused by name from the command line, a variable, a bake file and a Compose file.
- The plugin comes before a buildx of the user's own, and is found with another `DOCKER_CONFIG` or `HOME`. It also starts
  the image's buildx where one plugin directory only links to the other.

buildx reads `secrets+=` from 0.22.0 on: 0.13.1, 0.17.1 and 0.21.3 refused it as an `unknown key`, and 0.22.0 and 0.30.1
took it. The plugin leaves a bake without the secret where the image's buildx refuses it, which a unit test covers.

The tests in an Environment need KVM and Docker, and are skipped without them. A Task's checks skip them, and CI runs them
before a merge. The clients other than curl, public hosts and what goes past the plugin have no case.

## Not tested

- The certificate Egress makes, with the clients other than curl.
- Images based on Fedora, RHEL or openSUSE, which keep their trust bundle elsewhere, so the line for them is not known.
- git, Java, Ruby, PHP, .NET and other clients.
- `ADD` and `COPY` from a URL, and pulls of base images. They do not run in a step.
- Which secret wins when a project already uses the id `kitman-ca`. Such builds passed, but the winner was not established.
- arm64.

[mounts]: https://github.com/moby/buildkit/blob/v0.35.2/frontend/dockerfile/docs/reference.md#L969-L985
[mount]: https://github.com/moby/buildkit/blob/v0.35.2/solver/llbsolver/mounts/mount.go#L245-L270
[stubs]: https://github.com/moby/buildkit/blob/v0.35.2/executor/stubs.go#L49-L137
[limit]: https://github.com/moby/buildkit/blob/v0.35.2/session/secrets/secretsprovider/secretsprovider.go#L14-L15
[cli]: https://github.com/docker/cli/blob/v29.10.2/cli-plugins/manager/manager.go#L35-L126
[compose]: https://github.com/docker/compose/blob/v5.8.1/internal/build/bake.go#L489-L518
[cache]: https://docs.docker.com/build/cache/invalidation/
[node]: https://nodejs.org/docs/latest-v22.x/api/cli.html
[pip]: https://pip.pypa.io/en/stable/topics/https-certificates/

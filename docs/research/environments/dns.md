# Can an Environment's name lookups stay inside?

Yes for exact host names, no for wildcard entries. With a resolver inside the Environment, smolvm's own resolver closed
and the decider looking names up on the machine, all five clients reached their listed hosts, and no lookup of an
unlisted name was seen leaving. A listed name is still looked up on the machine, usually once for each connection. With
an entry such as `*.example.com`, a program can still put data in a name that the decider then looks up.

**`egress-decide` (KIT-1352) builds the first design**: that resolver, smolvm's closed with an empty name list, and a
decider that keeps reading until it has the name. It does not build the fallback, smolvm's name filter.

Tested on 2026-12-25 with smolvm `1.45.0` on x64.

## Each client

| Client           | Works with listed names? | An unlisted name                        |
| ---------------- | ------------------------ | --------------------------------------- |
| `curl`           | yes                      | connection reset, exit 35               |
| `git` over HTTPS | yes                      | connection reset, exit 128              |
| `npm`            | yes                      | `ECONNRESET`                            |
| A container      | yes                      | connection reset in BusyBox `wget`      |
| `docker build`   | yes, in a `RUN` step     | the `RUN` step or the `FROM` pull fails |

No DNS packet was recorded for any of the unlisted names. Two limits on the last two rows:

- **`FROM`**: no build pulled its base image from a listed registry, because `docker run` had already pulled it in the
  same VM. That pull worked, so one by `docker build` should too, but it was not seen.
- **User-defined networks**: a container on one worked as on Docker's default network, but only with the decider that
  decides once (below). The unlisted `FROM` registry was also tried with that decider alone.

## The design as tested

- A small resolver in the Environment listens on `198.18.0.1`, a loopback address with a /32 mask. It answers every A
  query with `198.18.0.2`, and every other type with an empty answer. `/etc/resolv.conf` links to a file that names it.
- The VM has `allowedHosts: []`, which closes smolvm's resolver, and a rule that redirects all TCP to the decider.
- The decider reads the TLS server name or the HTTP `Host`, looks up only a listed name, connects to what it finds, and
  ignores the address the program dialled.

It ran in a copy of Kitman's Environment image with the resolver added: Debian 13, kernel 6.18.67, curl 8.14.1 with
OpenSSL 3.5.10, git 2.47.3, Docker 29.10.2, buildx 0.39.1 and mise 2026.12.17. mise installed Node 24.11.0 with npm 11.6.1
through the decider. The container was Alpine 3.22.

The Engine, the decider and the VMs' network ran in one network namespace, where a raw socket recorded TCP and UDP frames
to ports 53 and 853. Two VMs without a name list showed that it sees leaks: their lookups of unlisted names went to
`1.1.1.1` and were recorded. It can lose frames under load, with 83 of 87 recorded on one interface during a burst, so
the results on single clients are the ones to rely on.

## Going around the resolver inside

- **Asking smolvm's resolver for an unlisted name** gets NXDOMAIN, and no lookup was recorded. That held over UDP to the
  gateway, `1.1.1.1` and `8.8.8.8`, over TCP to the gateway, and from a container. By smolvm's source, all guest UDP to
  port 53 lands on this resolver, and an empty list still counts as a filter ([`stack.rs`][stack], [`egress.rs`][egress]).
- **TCP to port 53 of a public resolver** goes to the decider, which refused it because it names no host.
- **Connecting to an address directly** was refused, without a lookup, when the connection named no host or an unlisted
  one, was neither TLS nor HTTP, or named a listed host on an unlisted port. One to `1.1.1.1` that named `example.com` was
  taken to `example.com`.
- **An unlisted `Host` header inside TLS** is not visible to the decider. The one listed server tried answered 403. A
  listed name on a shared front end that routes by `Host` could answer otherwise, and was not tried.
- **HTTP/3** timed out. The test does not show why; smolvm's documentation says it denies UDP that no rule allows
  ([`mediated-egress.md`][mediated]).

## Wildcard entries

With `*.example.com` listed, `curl https://data-in-a-label-0123456789.example.com/` made the decider look that whole name
up on the machine. The connection failed, but the lookup had left. Such a name should go to the machine's resolver and the
listed domain's name servers, which was not traced. That matters most where outsiders can hold names under the listed
domain: the lookup of a subdomain that is delegated to them reaches their name servers.

Kitman's [`egress-proxy.ts`](../../../packages/agent-runtime/src/egress-proxy.ts) takes any depth of subdomain for such an
entry, and [`harness-adapters.ts`](../../../packages/agent-runtime/src/harness-adapters.ts) lists `*.anthropic.com`,
`*.claude.ai`, `*.claude.com` and `*.githubcopilot.com`.

## What `egress-decide` has to get right

- **Keep reading until the name is there.** smolvm hands the decider what it read in at most 100 ms or 8 KiB, which can be
  nothing ([`tcp_relay.rs`][relay]). In four bursts of 100 `curl`s to a listed name, a decider that decides once got no
  bytes for 13, 36, 12 and 16 of them, and refused those. One that answers `redirect` and reads on, for at most 10 seconds,
  served all 300 of three bursts. That smolvm's limit caused the refusals is likely but was not traced.
- **Log the refused name.** A refused program does not see a failed lookup. It sees a reset connection, or a closed one when
  the decider had to wait for the name.
- **Do not listen on `127.0.0.1`.** On Docker's default network a container then got `8.8.8.8` and `8.8.4.4`, where
  smolvm answers NXDOMAIN. With `198.18.0.1`, containers there and build steps got that address. On a user-defined network
  a container got Docker's own `127.0.0.11`, which worked with `198.18.0.1`; `127.0.0.1` was not tried there.
- **Link `/etc/resolv.conf` to a file in the image, once the VM has started.** By its source, smolvm can rewrite a plain file
  but leaves a link whose target exists ([`storage.rs`][storage]). The link held through every step here. KIT-1352 found
  that the first start replaces a link the image itself has, so the image's entrypoint makes it.

The closed resolver and the one inside also held in a branched VM, after a pause and resume, and in a VM restored from a
checkpoint. One placeholder address for every name was enough for `curl` over HTTP/2: two names on one server got a
connection each.

## Why not smolvm's name filter

With the filter a refused name does show as a failed lookup: `curl` exits 6. But it has two traps, and by its source it
takes wildcards too, so it would leak the same way; that was not run.

- **An entry also admits subdomains.** With `example.com` listed, a lookup of `data-sub.example.com` went out. A leading `=`
  makes an entry match that exact host alone: `=github.com` kept `data-sub.github.com` in ([`host_pattern.rs`][pattern]).
- **It may not use the machine's resolver.** Where `/etc/resolv.conf` links into `/run`, as with systemd-resolved, lookups
  went to `1.1.1.1` and `8.8.8.8`. With smolvm's Landlock turned off they went to `127.0.0.53`.

## Kitman's Engine at the time

[`engine-http.ts`](../../../packages/agent-runtime/src/environment/engine-http.ts) then sent `allowedCidrs: []` and no
`allowedHosts`. A VM made with those network settings reports its network as off, yet its lookup of an unlisted name went
out to `1.1.1.1`. With `allowedHosts: []` added to those settings, a VM tried by hand got NXDOMAIN and nothing was recorded.
KIT-1352 added that, and a rule that denies UDP.

## The repeatable test

`bun run test:environments` has the case "keeps a VM's lookups inside once smolvm's own resolver is closed", in
[`environments-egress.test.ts`](../../../apps/cli/src/environments-egress.test.ts). It runs the Engine as its service in a network where
every address is the machine itself, and records each DNS query sent there to port 53. A VM with
`allowedHosts: []` asks its own resolver, its gateway, `1.1.1.1` and `8.8.8.8` for an unlisted name, over UDP: it gets
NXDOMAIN each time, and nothing is recorded. A VM without a name list asks the same, and its lookup is recorded.

The case covers smolvm's closed resolver over UDP; no query over TCP is made. The five clients were measured by hand and are not in the suite. KIT-1352 added
the case "reaches a listed name through Egress from Kitman's own image and its containers, and no other", with the resolver
inside, Egress, `curl` and a container. The case needs KVM, Docker and unprivileged user namespaces, and is
skipped without them, so Kitman's own checks may not run it: a person runs `bun run test:environments` before a merge.

## Not tested

- IPv6: the machine and its VMs had IPv4 only.
- arm64.
- TLS with an encrypted ClientHello, where the name the decider can read is not the real one.
- Lookups by another route, such as DNS over HTTPS to a listed host, which is an allowed connection.
- Clients that share a connection between names, such as browsers.
- How often the opening bytes come late on a quiet Runner.

KIT-1352 allows an Environment wildcard entries, as its Task asked for every form a `NetworkHost` has. The alternative is to
list exact hosts; which ones today's wildcards stand for was not researched.

[stack]: https://github.com/smol-machines/smolvm/blob/v1.45.0/crates/smolvm-network/src/stack.rs#L1127-L1195
[egress]: https://github.com/smol-machines/smolvm/blob/v1.45.0/crates/smolvm-network/src/egress.rs#L1239-L1243
[relay]: https://github.com/smol-machines/smolvm/blob/v1.45.0/crates/smolvm-network/src/tcp_relay.rs#L1629-L1647
[mediated]: https://github.com/smol-machines/smolvm/blob/v1.45.0/docs/mediated-egress.md
[storage]: https://github.com/smol-machines/smolvm/blob/v1.45.0/crates/smolvm-agent/src/storage.rs#L4993-L5035
[pattern]: https://github.com/smol-machines/smolvm/blob/v1.45.0/crates/smolvm-protocol/src/host_pattern.rs#L1-L6

# Swap a docker Step's Secret references in the Runner's proxy

- Status: Accepted
- Amended by: [ADR-0125](0125-run-every-run-in-a-microvm-of-its-own.md) (in `vm`, Egress swaps the references)
- Amended by: [ADR-0104](0104-run-a-loop-an-agent-wrote-inside-the-run-that-made-it.md) (its proxy also serves the program of a Loop an agent wrote, with one unopened route to Kitman's API beside it)
- Date: 2026-11-08
- Amends: [ADR-0090](0090-give-a-step-secret-references-and-swap-the-values-outside-its-sandbox.md) (docker no longer refuses Secrets)

## Context

ADR-0090 gave srt Steps Secret references and refused Secrets in docker, because docker's egress proxy, a script in a
Bun container, only tunnels `CONNECT` and cannot see a header to swap. That left docker Steps that sign in with a Step
Secret, such as Codex with `OPENAI_API_KEY`, unable to run.

The pinned srt exports the TLS-terminating proxy srt-step runs (`createHttpProxyServer` with a `MitmCA`), and the
Runner already holds the attempt's registry and reads its refusal log.

## Decision

- **A docker Step holds references too.** Its Secrets and its Kits' MCP Secrets reach its container, and the files the
  Runner writes in its home such as Codex's `auth.json`, as `secret://team/<NAME>` or `secret://workspace/<NAME>`. The
  values go to the same registry as in srt, under the Runner's `~/.cache/kitman/step-secrets/<attempt>`, which no
  container mounts.
- **The Runner's process swaps them.** For such a Step the Runner runs srt's TLS-terminating proxy in its own process,
  with a certificate authority of the attempt's own, Kitman's filter from srt-step and `refuseOpaqueTunnels`, and
  serves it on a Unix socket in the registry's directory. It sends only to the Step's network allowlist. The egress
  container no longer reaches the network itself: it sits on the attempt's internal network alone, so no other
  container reaches it, and only relays `kitman-egress:3128` to that socket, mounted alone. The Runner checks from it
  that the socket answers before the Harness starts. The agent's container trusts the attempt's CA through a read-only
  trust bundle and the trust variables srt sets.
- **Never the Runner's own host.** Because the proxy dials from the Runner, it refuses a host that is the Runner itself,
  whatever the network allows: loopback names and addresses, link-local and cloud metadata addresses, the unspecified
  address and the Runner's own addresses, with literals canonicalised as srt does. It also refuses the subnets of the
  Runner's docker networks (`docker0`, Swarm's `docker_gwbridge` and docker's `br-<id>` bridges, read at each request; a
  bridge renamed through `com.docker.network.bridge.name` is not recognised by its name), because the host routes to
  every one of them, attempts' internal networks included, where docker keeps a container out of all but its own. A name
  is resolved through srt's resolved-address guard, so one that resolves to such an address is refused too. A container
  never reached these.
- **The same rules as srt.** A reference in a header is swapped only over HTTPS toward one of its Secret's hosts; any
  other use, and any tunnel the proxy cannot see into, is refused with 403 and recorded once, without a value, as
  `secret_reference_refused` and in the Transcript. Revocation works as in srt.
- **An open network goes through the proxy too.** A docker Step whose Agent opens the network and that holds references
  sits on the internal network behind the relay, and the proxy sends to any host but the Runner's own and its docker
  networks'. It reaches HTTP and HTTPS only.
- **A docker Step with no Secrets has the egress container as its proxy.** It tunnels to the allowlist, or for an open
  network to any host but the Runner's own machine and its docker networks. There Kitman and the Step's git host stay
  reachable, each on its own port. No docker Step sits on the bridge.
- **The internal network gives the host no address.** Docker puts the gateway's on the host even for an internal
  network, which would reach what listens there without the proxy.

## Consequences

- `secrets_need_srt` is gone. A docker Step with Secrets fails with `secret_proxy_unavailable` when the Runner cannot
  serve the proxy's socket, or the egress container cannot connect to it. A later failure to connect is answered 502.
- Every HTTPS request of such a Step is TLS-terminated: a client that pins certificates, or ignores the trust
  variables, cannot reach HTTPS from it.
- The proxy's traffic leaves from the Runner's host, not from the egress container, but never to that host itself.
- docker's daemon must be able to mount a Unix socket from the Runner's filesystem, as it does on Linux. A path longer
  than a Unix socket allows (about 104 bytes, set by the Runner's home) fails the Step.
- A Harness provider key in the Runner's environment still does not reach a docker Step: there a Harness signs in only
  with the Step's Secrets.

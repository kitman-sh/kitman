# Does Kitman's own proxy work behind the Engine's egress hook?

Yes, for swapping references. Behind the hook of smolvm 1.45.0, Kitman's unchanged proxy swaps a reference for its
Secret's host and refuses it for another.

| Question                 | Answer                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------- |
| Swap for an allowed host | Yes                                                                                                           |
| Refuse for another host  | Yes                                                                                                           |
| HTTP/2                   | No. A client that also offers HTTP/1.1 falls back to it; one that offers only HTTP/2 fails                    |
| Streamed answer          | Yes                                                                                                           |
| 200 MB download          | Yes                                                                                                           |
| WebSocket                | No                                                                                                            |
| Added time per request   | About 0.9 ms with a reference and 0.7 ms without, on a kept-alive connection; about 5.9 ms on a new connection |

The times are medians from a busy machine with a local upstream; [Added time](#added-time) gives their limits.

## What was run

Measured on 2026-12-25 with throwaway code, against repository commit `7c140508`. That code, its logs and its raw timings
were not kept, so the figures here cannot be checked again without a new run. The swap and the refusal can: they are
cases of the environment suite.

- A VM's only egress rule redirected TCP to a decider. The decider read the `SMOLMEG2` prelude, compared the token, took
  the server name from the ClientHello and sent `CONNECT name:port` to an unmodified `startDockerSecretProxy`. Once the
  proxy answered 200, it told the Engine to redirect, passed on the first bytes and piped both ways.
- The upstream was a local HTTPS server. As a control, the decider piped a second server name straight to it, past the
  proxy.
- Versions: smolvm 1.45.0 (x64), sandbox-runtime 0.0.81, Bun 1.5.0 for the proxy and the decider, Node 26.15.1 upstream,
  Node 24.24.0 in the VM, Linux 7.3.6 on a Ryzen 9 3900X.

## Repeating it

`bun run test:environments` holds two cases, with BusyBox `wget` in the suite's Alpine image and the decider in
`apps/cli/src/secret-proxy-decider.test-support.ts`:

- "swaps a reference for its Secret's host in a connection the Engine redirects to Kitman's proxy"
- "refuses the same reference for another host in a connection the Engine redirects to Kitman's proxy"

They need KVM. A Task's checks skip them, so a person must run `bun run test:environments` by hand before a merge. The
other answers on this page have no case, apart from the late ClientHello below.

## Swapping and refusing

- A Bearer reference and a Basic credential holding the reference both reached the allowed host with the value.
- The same reference for another host the network allows was answered 403, never reached the upstream, and was recorded
  as a refusal. So was an unknown reference.
- The TLS server name decides, not the `Host` header or the address the VM dialled. The proxy resolves the name and
  connects by itself, and overwrites `Host`.
- A wrong token, a wrong magic, a blocked host, a host off the list and a TLS connection without a server name were all
  denied before a tunnel opened. The VM then sees a reset connection, with no reason. The run did not record what target
  the decider sent the proxy for the connection without a name, so it does not show that a network set to `open` would
  deny one too.
- The throwaway decider denied every connection without TLS, plain HTTP included. By its source, the proxy refuses a
  CONNECT that carries no TLS; that was not tried through the hook.
- A client that does not trust the proxy's CA fails with a certificate error.

## HTTP/2, streaming, downloads and WebSocket

- **HTTP/2**: the proxy offers only `http/1.1`. A client that offered both got HTTP/1.1; one that offered only HTTP/2
  failed with `no_application_protocol`. Both spoke HTTP/2 through the control, so the limit is the proxy's, not the
  hook's.
- **Streaming**: 30 server-sent events sent 100 ms apart arrived as 30 chunks, 93 to 110 ms apart. Two requests that
  were silent for 330 s, one before its response head and one between events, both completed.
- **Large download**: three downloads of 200 MiB arrived whole, with the right sha256, in 0.84 to 1.24 s; the control took
  0.98 to 1.85 s. The process holding the proxy and the decider rose from 78 to at most 158 MiB. With a VM that stopped
  reading, the upstream was held back at 13 MiB. A 20 MiB upload arrived whole too.
- **WebSocket**: the upgrade was reset, with and without a reference, while the control answered 101 and echoed a frame.
  sandbox-runtime closes every upgrade before Kitman's filter is asked, so nothing is recorded as refused.

## Added time

Medians, against a VM without the hook:

| Connection            | No hook | Hook and decider | With the proxy | With a reference to swap |
| --------------------- | ------- | ---------------- | -------------- | ------------------------ |
| Kept alive (600 each) | 0.51 ms | 0.71 ms          | 1.18 ms        | 1.38 ms                  |
| New (200 each)        | 6.04 ms | 7.33 ms          | 11.97 ms       | 11.97 ms                 |

The 95th percentile of a new connection went from 13.2 to 29.2 ms with a reference.

Read these as rough. The machine had a load of 27 to 29 on 24 threads, and the VM without the hook ran on a second Engine.
Neither a quiet machine nor swapped Engines were tried, so whether the true cost is higher or lower is not known. The
upstream was local, so network distance is not in them.

Certificates cost extra. The first name on a new CA took a median of 54 ms in the proxy's process, and each further new
name 1.35 ms.

## Limits to plan for

- **The Engine's hold**: a VM connection that sent nothing reached the decider after 100.6 to 102.9 ms. By the Engine's
  source, the hold ends early on a whole TLS record, a whole HTTP/1 request head, 8 KiB, the first segment of another
  protocol, or the client closing its side. A ClientHello from Node 24 arrived whole, in about 1.6 KB.
- **A late ClientHello**: the first bytes can be empty, so a decider cannot rely on them for the server name. BusyBox
  `wget` connects before it starts its TLS helper. In a full suite run on 2026-12-26, with a decider that denied a
  connection without a name, one request failed with a reset connection; delaying the helper by 0.5 s gave the same error
  each time. The suite's decider now answers such a connection with redirect, waits for the whole ClientHello and then asks
  the proxy. A refusal can then only close the connection. The swap case covers this.
- **The Engine's time limits**, read in its source and not waited for: it ends a redirected connection after 30 minutes
  idle or 24 hours, and waits 2 s to connect to the decider and 15 s for its answer.
- **Kept-alive connections**: the proxy closes one that is idle for 6 s after a response. The client then opened a new
  one.
- **Tunnels**: one proxy holds at most 256 at once and answers 503 past that, by its source. A proxy shared by every VM of
  a Runner shares those 256.
- **The CA**: the proxy's trust bundle was 179,588 characters. smolvm takes at most 131,071 bytes for one argument of a
  command, so the bundle has to go in as a file.
- **Reading the server name**: `serverNameFromClientHello` is an internal module of sandbox-runtime, not part of its public
  API.

## Private addresses

As Kitman runs the Engine, with its strict egress floor, connections the VM dialled to `10.1.2.3`, `192.168.77.7` and its
gateway were refused before the decider was asked. With the floor set to `metadata`, the decider was asked about all
three. Their 200 answers do not show that a host on a private network was reached, because the proxy connects by name and
not to the address dialled.

This does not mean that a private host needs another floor. The floor judges the address the VM dials. If the VM resolves
the name to an address outside the floor, as it did here with `192.0.2.10`, the proxy resolves the name itself, and
sandbox-runtime's address guard does not deny the RFC 1918 ranges by default. Reaching a private host that way was not
tested.

## Not tested

- git, curl, package managers and the Harnesses. Only Node 24 and BusyBox `wget` ran in the VM, so whether any Harness
  needs WebSocket or only HTTP/2 is open.
- A ClientHello longer than 8 KiB, or one cut off in the first bytes.
- An answer silent for the Engine's 30 minutes.
- arm64.

## Sources

- Kitman: `docker-secret-proxy.ts`, `secret-proxy.ts`, `srt-step.ts` and `egress-proxy.ts` in
  `packages/agent-runtime/src`, and `apps/cli/src/runner-engine.ts`.
- sandbox-runtime 0.0.81: `http-proxy.js`, `tls-terminate-proxy.js`, `mitm-ca.js`, `mitm-leaf.js` and
  `resolved-address-guard.js` in `dist/sandbox`.
- smolvm 1.45.0: [mediated egress](https://github.com/smol-machines/smolvm/blob/v1.45.0/docs/mediated-egress.md),
  [the relay](https://github.com/smol-machines/smolvm/blob/v1.45.0/crates/smolvm-network/src/tcp_relay.rs),
  [the egress floor](https://github.com/smol-machines/smolvm/blob/v1.45.0/crates/smolvm-network/src/egress.rs),
  [the server](https://github.com/smol-machines/smolvm/blob/v1.45.0/src/cli/serve.rs) and
  [the argument limit](https://github.com/smol-machines/smolvm/blob/v1.45.0/src/api/mod.rs).

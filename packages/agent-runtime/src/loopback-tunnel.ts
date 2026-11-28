import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as net from 'node:net'
import { tempDirectoryScoped } from './temp-directory'

export class LoopbackTunnelUnavailable extends Data.TaggedError('LoopbackTunnelUnavailable')<{
  readonly reason: string
}> {}

/** What a loopback tunnel forwards, and how it knows the service answers through it. */
export type LoopbackTunnel = {
  /** The service's name in the tunnel's failure messages. */
  readonly service: string
  readonly hostPort: number
  readonly listenPort: number
  /** A shell command whose output, sent to the service, makes it answer. */
  readonly probe: string
  /** The shell command reading the service's answer from its output. */
  readonly read: string
  /** The `case` patterns an answer matches once the service is up. */
  readonly answers: string
  /** A shell command serving `listenPort` in place of socat's, which forwards each connection as it is. */
  readonly listener?: string
}

/**
 * Runs the check in `$1` with a tunnel on the sandbox's own `127.0.0.1:<listenPort>` to the Runner's
 * `127.0.0.1:<hostPort>`, through srt's HTTP proxy: srt lets no socket out of its network namespace, and a database
 * or Docker client knows no proxy. It runs the check only once the service itself answers through the tunnel.
 */
export const srtLoopbackTunnel = (tunnel: LoopbackTunnel) =>
  [
    'proxy=${HTTP_PROXY:?srt set no HTTP_PROXY}',
    'proxy=${proxy#*://}',
    'proxy=${proxy%%/*}',
    'auth=',
    'case $proxy in *@*)',
    // The proxy's credential is percent-encoded in the URL, and socat sends it as it is given.
    `  auth=$(printf %s "\${proxy%@*}" | awk 'BEGIN { for (i = 1; i < 256; i++) hex[sprintf("%02X", i)] = sprintf("%c", i) }
    { out = ""; while (match($0, /%[0-9A-Fa-f][0-9A-Fa-f]/)) { out = out substr($0, 1, RSTART - 1) hex[toupper(substr($0, RSTART + 1, 2))]; $0 = substr($0, RSTART + 3) } printf "%s", out $0 }')`,
    '  proxy=${proxy##*@} ;;',
    'esac',
    'log=$(mktemp)',
    // socat ends a connection 0.5s after one side's EOF; a job attached by stdin sends its output long after.
    `${tunnel.listener ?? `socat -t 86400 TCP-LISTEN:${tunnel.listenPort},bind=127.0.0.1,fork,reuseaddr "PROXY:\${proxy%:*}:127.0.0.1:${tunnel.hostPort},proxyport=\${proxy##*:}\${auth:+,proxyauth=$auth}"`} 2>"$log" &`,
    'tunnel=$!',
    `fail() { echo "Kitman: the ${tunnel.service} tunnel did not open: $1" >&2; cat "$log" >&2; kill $tunnel 2>/dev/null; rm -f "$log"; exit 1; }`,
    'tries=0',
    'while :; do',
    '  kill -0 $tunnel 2>/dev/null || fail "its listener stopped"',
    // Holding its side open until the answer is back: a proxy may close a half-closed connection at once.
    `  answer=$( (${tunnel.probe}; sleep 1) | socat - TCP:127.0.0.1:${tunnel.listenPort} 2>/dev/null | ${tunnel.read})`,
    `  case $answer in ${tunnel.answers}) break ;; esac`,
    '  tries=$((tries + 1))',
    `  [ $tries -lt 30 ] || fail "${tunnel.service} did not answer through it"`,
    '  sleep 0.2',
    'done',
    // A listener that failed to bind has exited by now, and the answer came from whatever holds the port.
    'kill -0 $tunnel 2>/dev/null || fail "its listener stopped"',
    'sh -c "$1"',
    'status=$?',
    'kill $tunnel 2>/dev/null',
    'rm -f "$log"',
    'exit $status'
  ].join('\n')

/**
 * Serves `<dir>/<socket>`, forwarding each connection to the Runner's `127.0.0.1:<hostPort>`. srt on macOS shares the
 * host's loopback, so a check there reaches a service by this socket, which its policy allows alone, rather than by a
 * port.
 */
export const loopbackSocketForwarder = (hostPort: number, socket: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    // macOS limits a socket's path to 104 bytes, and its seatbelt matches the path with links resolved.
    const dir = yield* Effect.flatMap(tempDirectoryScoped(fs, { prefix: 'kitman-lo-' }), fs.realPath).pipe(
      Effect.mapError(error => new LoopbackTunnelUnavailable({ reason: error.message }))
    )

    yield* Effect.acquireRelease(
      Effect.callback<{ server: net.Server; open: Set<net.Socket> }, LoopbackTunnelUnavailable>(resume => {
        const open = new Set<net.Socket>()

        const server = net.createServer({ allowHalfOpen: true }, client => {
          const upstream = net.connect({ port: hostPort, host: '127.0.0.1', allowHalfOpen: true })

          for (const connection of [client, upstream]) {
            open.add(connection)
            connection.on('close', () => open.delete(connection))
          }

          client.pipe(upstream)
          upstream.pipe(client)
          client.on('error', () => upstream.destroy())
          upstream.on('error', () => client.destroy())
        })

        server.once('error', error => resume(Effect.fail(new LoopbackTunnelUnavailable({ reason: error.message }))))
        server.listen(`${dir}/${socket}`, () => resume(Effect.succeed({ server, open })))
      }),
      ({ server, open }) =>
        Effect.callback<void>(resume => {
          server.close(() => resume(Effect.void))
          // close waits for open connections, which the checks have finished with.
          open.forEach(connection => connection.destroy())
        })
    )

    return dir
  })

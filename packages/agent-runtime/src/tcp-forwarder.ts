// Runs alone inside a check Docker daemon's API forwarder container, so it imports nothing outside Node.
import { once } from 'node:events'
import { connect, createServer, type Server } from 'node:net'

/** Forwards each connection to `port` on to `target:targetPort`, and only there. */
export const startTcpForwarder = (input: {
  readonly port: number
  readonly target: string
  readonly targetPort: number
}): Promise<Server> => {
  // A Docker client attached to a container stops sending long before the container's output ends.
  const server = createServer({ allowHalfOpen: true }, client => {
    const upstream = connect({ port: input.targetPort, host: input.target, allowHalfOpen: true })

    client.pipe(upstream)
    upstream.pipe(client)
    client.on('error', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
  }).listen(input.port, '0.0.0.0')

  return once(server, 'listening').then(() => server)
}

if (import.meta.main)
  await startTcpForwarder({
    port: Number(Bun.argv[2]),
    target: Bun.argv[3] ?? '',
    targetPort: Number(Bun.argv[4])
  })

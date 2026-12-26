import { createSocket } from 'node:dgram'
import { createServer } from 'node:net'

/** The name a DNS query asks for. */
const nameIn = (query: Buffer) => {
  const labels: string[] = []
  let at = 12

  for (let length = query[at] ?? 0; length > 0; length = query[at] ?? 0) {
    labels.push(query.toString('latin1', at + 1, at + 1 + length))
    at += length + 1
  }

  return labels.join('.')
}

const record = (query: Buffer) => process.stdout.write(`${nameIn(query)}\n`)

const udp = createSocket('udp4', record)

// Over TCP a query's length comes before it.
const tcp = createServer(socket => {
  socket.on('error', () => socket.destroy())
  socket.once('data', bytes => record(Buffer.from(bytes).subarray(2)))
})

// An empty line says that it is listening.
udp.bind(53, '0.0.0.0', () => tcp.listen(53, '0.0.0.0', () => process.stdout.write('\n')))

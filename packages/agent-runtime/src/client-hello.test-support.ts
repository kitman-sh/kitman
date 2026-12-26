import { serverNameFromClientHello } from '@anthropic-ai/sandbox-runtime/dist/sandbox/tls-terminate-proxy.js'

/** The server name a connection's first bytes ask for, or undefined where they are not a ClientHello that names one. */
export const clientHelloServerName = (bytes: Buffer) => {
  const name = serverNameFromClientHello(bytes)

  return name.kind === 'name' ? name.name : undefined
}

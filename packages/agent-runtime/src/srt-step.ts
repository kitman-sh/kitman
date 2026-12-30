import { type FilterRequestCallback, SandboxRuntimeConfigSchema } from '@anthropic-ai/sandbox-runtime'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- srt's library runs the sandbox in a plain process, as its CLI does
import { spawn } from 'node:child_process'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { readFileSync } from 'node:fs'
import type { SrtSettings } from './srt-sandbox'
import {
  appendSecretRefusals,
  decideSecretRequest,
  isDecidedByBody,
  readSecretRegistry,
  type SecretRefusal,
  type SecretRegistry,
  type SecretRequest
} from './secret-proxy'

const maxReadBody = 1024 * 1024

/** The body of `request`, or undefined where it is longer than Kitman reads. */
const wholeBody = ({ body }: Request): Promise<Uint8Array | undefined> => {
  if (body === null) return Promise.resolve(new Uint8Array())
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0

  const rest = (): Promise<Uint8Array | undefined> =>
    reader.read().then(({ done, value }) => {
      if (done) return Buffer.concat(chunks)
      size += value.length
      chunks.push(value)

      if (size <= maxReadBody) return rest()
      // Not waited for: it ends only once the proxy lets go of its copy too, after this decision.
      reader.cancel().catch(() => undefined)

      return undefined
    })

  return rest()
}

type RequestDecision = Awaited<ReturnType<FilterRequestCallback>>

/** The filter srt asks about each request, which reads the registry only for a request that carries a reference. */
export const secretRequestFilter =
  (
    readRegistry: () => SecretRegistry | undefined,
    refused: (refusals: readonly SecretRefusal[]) => void,
    /** Told of each manifest that a registry took, with the digest it answered, if any. */
    pushed?: (manifest: { readonly repository: string; readonly manifest: string; readonly digest?: string }) => void
  ): FilterRequestCallback =>
  (request, info) => {
    const url = new URL(request.url)

    const asked: SecretRequest = {
      method: request.method,
      headers: [...request.headers.entries()],
      host: info?.target?.host ?? url.hostname,
      port: info?.target?.port ?? (url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port)),
      target: info?.requestTarget ?? `${url.pathname}${url.search}`,
      scheme: info?.scheme ?? (url.protocol === 'https:' ? 'https' : 'http')
    }

    const decided = (body?: Uint8Array): RequestDecision => {
      const decision = decideSecretRequest({ ...asked, ...(body === undefined ? undefined : { body }) }, readRegistry)

      if (decision.action === 'allow') {
        const { setHeaders, pushes } = decision

        return {
          action: 'allow',
          ...(setHeaders === undefined ? undefined : { setHeaders: setHeaders.map(([name, value]) => [name, value]) }),
          ...(pushes === undefined || pushed === undefined
            ? undefined
            : {
                onResponse: (status, headers) => {
                  const [digest] = [headers['docker-content-digest'] ?? []].flat()

                  if (status >= 200 && status < 300)
                    pushed({ ...pushes, ...(digest === undefined ? undefined : { digest }) })
                }
              })
        }
      }

      refused(decision.refusals)

      return { action: 'deny', status: 403, mark: 'secret-refused', reason: decision.reason }
    }

    return isDecidedByBody(asked, readRegistry) ? wholeBody(request).then(decided) : Promise.resolve(decided())
  }

/** The filter over the registry in `registryFile`, beside which it records its refusals. */
export const secretFilter = (registryFile: string) =>
  secretRequestFilter(
    () => readSecretRegistry(registryFile),
    refusals => {
      // A refusal the Runner cannot record still refuses.
      try {
        appendSecretRefusals(registryFile, refusals)
      } catch {}
    }
  )

/**
 * srt's config for Kitman's srt settings, parsed as srt's CLI parses a settings file, with the secret filter. TLS to
 * `unopenedHosts` passes through as the sandbox sent it, still only where the settings' allowlist lets it.
 */
export const stepSandboxConfig = (
  settings: SrtSettings,
  registryFile: string,
  unopenedHosts: readonly string[] = []
) => {
  const parsed = SandboxRuntimeConfigSchema.safeParse({
    ...settings,
    network: {
      ...settings.network,
      ...(unopenedHosts.length === 0
        ? // A tunnel the filter cannot see into would carry a reference past it unrefused and unrecorded.
          { tlsTerminate: {}, refuseOpaqueTunnels: true }
        : // srt refuses every opaque tunnel or none; one that carries a reference past the filter carries no value.
          { tlsTerminate: { excludeDomains: [...unopenedHosts] }, refuseOpaqueTunnels: false })
    }
  })

  return parsed.success
    ? {
        success: true as const,
        data: { ...parsed.data, network: { ...parsed.data.network, filterRequest: secretFilter(registryFile) } }
      }
    : parsed
}

/** Why a tunnel is refused that the filter could not see into, so could not check for references. */
export const opaqueTunnelRefusal =
  'A tunnel Kitman cannot see into, such as SOCKS or a CONNECT without TLS, is refused.'

const opaqueConnectReasons = 'tunnel carries no TLS|this proxy does not tunnel CONNECTs'

/** Whether srt refused a CONNECT for `reason` because it could not see into the tunnel. */
export const isOpaqueConnectReason = (reason: string) => new RegExp(`^(?:${opaqueConnectReasons})`).test(reason)

const opaqueTunnel = new RegExp(
  `^deny (?:socks-tunnel (\\S+) \\(refuseOpaqueTunnels\\)|http-request CONNECT (\\S+) \\((?:${opaqueConnectReasons})[^)]*\\))`
)

/** The host of a tunnel srt refused because the filter could not see into it, from its violation line. */
export const refusedTunnelHost = (line: string) => {
  const match = opaqueTunnel.exec(line)

  return match === null ? undefined : (match[1] ?? match[2])
}

const shellQuoted = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`

const argument = (args: readonly string[], flag: string) => {
  const at = args.indexOf(flag)

  return at === -1 ? undefined : args[at + 1]
}

/**
 * `srt-step --settings <file> --secrets <registry> [--unopened <host>,...] -- <command>`: srt around `command`, with TLS
 * terminated in this process, outside the sandbox, so `secretFilter` swaps the Step's references for their values on the
 * way out. TLS to the `--unopened` hosts is not terminated.
 */
// oxlint-disable-next-line effecttsgo/async-function -- as above
export const runSrtStep = async (args: readonly string[]) => {
  const separator = args.indexOf('--')
  const options = separator === -1 ? args : args.slice(0, separator)
  const settingsFile = argument(options, '--settings')
  const registryFile = argument(options, '--secrets')
  const unopenedHosts = argument(options, '--unopened')?.split(',') ?? []
  const command = separator === -1 ? [] : args.slice(separator + 1)

  if (settingsFile === undefined || registryFile === undefined || command.length === 0) {
    // oxlint-disable-next-line effecttsgo/global-console -- as above
    console.error('Usage: srt-step --settings <file> --secrets <registry> [--unopened <host>,...] -- <command>')
    process.exit(2)
  }

  // srt's debug log would show the headers it forwards, values included.
  // oxlint-disable-next-line effecttsgo/process-env -- as above
  delete process.env.SRT_DEBUG

  const { SandboxManager } = await import('@anthropic-ai/sandbox-runtime')
  // SAFETY: the Runner wrote this file from srtSettings, and stepSandboxConfig parses it with srt's own schema.
  const settings = JSON.parse(readFileSync(settingsFile, 'utf8')) as SrtSettings
  const config = stepSandboxConfig(settings, registryFile, unopenedHosts)

  if (!config.success) {
    // oxlint-disable-next-line effecttsgo/global-console -- as above
    console.error(`srt-step: ${settingsFile} does not hold a valid srt config: ${config.error.message}`)
    process.exit(2)
  }

  await SandboxManager.initialize(config.data)

  const recorded = new WeakSet<object>()

  SandboxManager.getSandboxViolationStore().subscribe(violations => {
    const refusals = violations.flatMap(violation => {
      if (recorded.has(violation)) return []
      recorded.add(violation)
      const host = refusedTunnelHost(violation.line)

      return host === undefined ? [] : [{ host, reason: opaqueTunnelRefusal }]
    })

    if (refusals.length === 0) return

    try {
      appendSecretRefusals(registryFile, refusals)
    } catch {}
  })

  const child = spawn(await SandboxManager.wrapWithSandbox(command.map(shellQuoted).join(' ')), {
    shell: true,
    stdio: 'inherit'
  })

  child.on('exit', (code, signal) => {
    SandboxManager.cleanupAfterCommand()
    process.exit(signal === null ? (code ?? 0) : signal === 'SIGINT' || signal === 'SIGTERM' ? 0 : 1)
  })
  child.on('error', error => {
    // oxlint-disable-next-line effecttsgo/global-console -- as above
    console.error(`Failed to execute command: ${error.message}`)
    process.exit(1)
  })

  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => child.kill(signal))
}

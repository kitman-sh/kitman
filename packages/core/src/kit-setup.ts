import * as Schema from 'effect/Schema'
import { AgentEnvironmentFragment } from './agent-environment'

/** What a Kit's agents get; `instructions` is a Markdown file for the Harness's managed instructions block. */
export const KitSetup = Schema.Struct({
  ...AgentEnvironmentFragment.fields,
  instructions: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

export type KitSetup = typeof KitSetup.Type

export const SetupFile = Schema.Union([
  Schema.Struct({ utf8: Schema.String }),
  Schema.Struct({ base64: Schema.String })
])

export type SetupFile = typeof SetupFile.Type

/**
 * A built Kit's setup with every file it names, by path in the archive; each source in `setup` is a local path into
 * `files`. Stored by digest beside program bundles.
 */
export const SetupArchive = Schema.Struct({ setup: KitSetup, files: Schema.Record(Schema.String, SetupFile) })

export type SetupArchive = typeof SetupArchive.Type

type McpTransport = NonNullable<KitSetup['mcpServers']>[number]['transport']

/** The Secrets an MCP server's environment and headers name by `{env:NAME}`. */
export const kitMcpSecretNames = (transport: McpTransport) =>
  Object.values((transport.kind === 'stdio' ? transport.env : transport.headers) ?? {}).flatMap(value =>
    [...value.matchAll(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/gu)].flatMap(match =>
      match[1] === undefined ? [] : [match[1]]
    )
  )

/** The Secrets the MCP servers of Kit setups in priority order read, the first Kit to name a server winning it. */
export const kitSecretNames = (setups: readonly KitSetup[]) => {
  const servers = new Map<string, McpTransport>()

  for (const setup of setups)
    for (const server of setup.mcpServers ?? [])
      if (!servers.has(server.name)) servers.set(server.name, server.transport)

  return [...new Set([...servers.values()].flatMap(kitMcpSecretNames))]
}

/** The MCP server Kitman provides itself, which no Kit may declare. */
export const kitmanMcpServer = 'kitman'

/** A Kit version a Run was admitted with, from the Owner layer that provides it; `personal` only in a person's sync. */
export type RunKitPin = {
  readonly name: string
  readonly version: string
  readonly setupDigest: string
  readonly layer: 'personal' | 'team' | 'workspace'
}

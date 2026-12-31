import {
  SimilarKinds,
  SimilarMaxLimit,
  type SimilarItem,
  type SimilarKind,
  type SimilarLexicalReason,
  type SimilarResult
} from '@kitman/core'
import { TaskKey } from '@kitman/core/task-key'
import * as Schema from 'effect/Schema'

const isTaskKey = Schema.is(TaskKey)

const isSimilarKind = (value: string): value is SimilarKind => SimilarKinds.some(kind => kind === value)

export type SimilarTarget =
  | { readonly kind: 'task_key'; readonly key: string }
  | { readonly kind: 'source'; readonly sourceKind: SimilarKind; readonly id: string }
  | { readonly kind: 'text'; readonly text: string }

export type SimilarCommandOptions = {
  readonly target: SimilarTarget
  readonly kinds: readonly SimilarKind[]
  readonly team?: string
  readonly limit?: number
  readonly json: boolean
  readonly apiUrl?: string
  readonly workspace?: string
}

export const similarUsage = [
  'Usage: kitman similar <task-key|kind:id> [--kinds <kind,...>] [--team <team>] [--limit <n>] [--json]',
  '       kitman similar --text "<words>" [--kinds <kind,...>] [--team <team>] [--limit <n>] [--json]',
  `Kinds: ${SimilarKinds.join(', ')}`
].join('\n')

const lexicalReasonWords: Record<SimilarLexicalReason, string> = {
  no_embedder: 'no embedder is configured',
  no_vectors: 'no embeddings are stored yet',
  opted_out: 'this Team opted out of embeddings',
  no_runner: 'no capable Runner is online',
  timed_out: 'embedding timed out'
}

const taskLinkPattern = /^\/work\/tasks\/([^/?#]+)(?:[?#].*)?$/u

const parseKindsValue = (
  raw: string
): { readonly ok: true; readonly kinds: readonly SimilarKind[] } | { readonly ok: false; readonly message: string } => {
  const parts = raw.split(',').map(part => part.trim())

  if (parts.length === 0 || parts.some(part => part === '')) {
    return {
      ok: false,
      message: `--kinds requires a comma-separated list of ${SimilarKinds.join(', ')}`
    }
  }

  const kinds: SimilarKind[] = []

  for (const part of parts) {
    if (!isSimilarKind(part)) {
      return {
        ok: false,
        message: `Unknown kind ${part}; expected one of ${SimilarKinds.join(', ')}`
      }
    }

    if (!kinds.includes(part)) kinds.push(part)
  }

  return { ok: true, kinds }
}

const parseTargetValue = (
  raw: string
): { readonly ok: true; readonly target: SimilarTarget } | { readonly ok: false; readonly message: string } => {
  const colon = raw.indexOf(':')

  if (colon !== -1) {
    const sourceKind = raw.slice(0, colon)
    const id = raw.slice(colon + 1)

    if (!isSimilarKind(sourceKind)) {
      return {
        ok: false,
        message: `Unknown kind ${sourceKind}; expected one of ${SimilarKinds.join(', ')}`
      }
    }

    if (id.trim() === '') return { ok: false, message: `Expected ${sourceKind}:<id>` }

    return { ok: true, target: { kind: 'source', sourceKind, id } }
  }

  const upperKey = raw.trim().toUpperCase()

  if (isTaskKey(upperKey)) return { ok: true, target: { kind: 'task_key', key: upperKey } }

  return {
    ok: false,
    message: `Invalid target "${raw}". Pass a Task key (for example KIT-42), <kind>:<id> (${SimilarKinds.join(', ')}), or --text "<words>".`
  }
}

export const parseSimilarArgs = (
  args: readonly string[]
):
  | { readonly ok: true; readonly options: SimilarCommandOptions }
  | { readonly ok: false; readonly message: string } => {
  let positional: string | undefined
  let text: string | undefined
  let kinds: readonly SimilarKind[] | undefined
  let team: string | undefined
  let limit: number | undefined
  let json = false
  let apiUrl: string | undefined
  let workspace: string | undefined

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]

    if (arg === undefined) continue

    if (arg === '--json') {
      json = true
    } else if (arg === '--text') {
      const value = args[++index]

      if (value === undefined || value.trim() === '' || value.startsWith('--'))
        return { ok: false, message: '--text requires non-empty words' }

      if (text !== undefined) return { ok: false, message: '--text may be given once' }
      text = value
    } else if (arg === '--kinds') {
      const value = args[++index]

      if (value === undefined || value.startsWith('--'))
        return { ok: false, message: `--kinds requires a comma-separated list of ${SimilarKinds.join(', ')}` }

      if (kinds !== undefined) return { ok: false, message: '--kinds may be given once' }

      const parsedKinds = parseKindsValue(value)

      if (!parsedKinds.ok) return parsedKinds
      kinds = parsedKinds.kinds
    } else if (arg === '--team') {
      const value = args[++index]

      if (value === undefined || value.trim() === '' || value.startsWith('--'))
        return { ok: false, message: '--team requires a value' }
      team = value
    } else if (arg === '--limit') {
      const value = args[++index]
      const parsed = value === undefined ? Number.NaN : Number(value)

      if (!Number.isInteger(parsed) || parsed < 1 || parsed > SimilarMaxLimit)
        return { ok: false, message: `--limit requires an integer from 1 to ${SimilarMaxLimit}` }
      limit = parsed
    } else if (arg === '--api-url') {
      const value = args[++index]

      if (value === undefined || value.trim() === '' || value.startsWith('--'))
        return { ok: false, message: '--api-url requires a value' }
      apiUrl = value
    } else if (arg === '--workspace') {
      const value = args[++index]

      if (value === undefined || value.trim() === '' || value.startsWith('--'))
        return { ok: false, message: '--workspace requires a value' }
      workspace = value
    } else if (arg.startsWith('-')) {
      return { ok: false, message: `Unknown option for similar: ${arg}` }
    } else {
      if (positional !== undefined)
        return { ok: false, message: `Expected a single target (<task-key|kind:id>), not ${arg}` }
      positional = arg
    }
  }

  if (positional !== undefined && text !== undefined)
    return { ok: false, message: 'Pass either <task-key|kind:id> or --text "<words>", not both' }

  if (positional === undefined && text === undefined) return { ok: false, message: similarUsage }

  const targetResult:
    | { readonly ok: true; readonly target: SimilarTarget }
    | { readonly ok: false; readonly message: string } =
    text !== undefined ? { ok: true, target: { kind: 'text', text } } : parseTargetValue(positional ?? '')

  if (!targetResult.ok) return targetResult

  return {
    ok: true,
    options: {
      target: targetResult.target,
      kinds: kinds ?? [...SimilarKinds],
      ...(team === undefined ? undefined : { team }),
      ...(limit === undefined ? undefined : { limit }),
      json,
      ...(apiUrl === undefined ? undefined : { apiUrl }),
      ...(workspace === undefined ? undefined : { workspace })
    }
  }
}

const displayRef = (item: SimilarItem): string => {
  if (item.kind === 'task') {
    const match = taskLinkPattern.exec(item.link)

    if (match?.[1] !== undefined) {
      try {
        return decodeURIComponent(match[1])
      } catch {
        return item.id
      }
    }
  }

  return item.id
}

const displayOwner = (item: SimilarItem, teamKeys?: ReadonlyMap<string, string>): string => {
  if (item.owner.kind === 'workspace') return 'workspace'

  const teamKey = teamKeys?.get(item.owner.teamId)

  return teamKey !== undefined ? `team:${teamKey}` : `team:${item.owner.teamId}`
}

export const formatSimilarResult = (result: SimilarResult, teamKeys?: ReadonlyMap<string, string>): string => {
  const lines: string[] = []

  if (result.mode === 'lexical_only') {
    lines.push(`Mode: found by words only (${result.lexicalReason} — ${lexicalReasonWords[result.lexicalReason]})`)
  }

  const ordered = [...result.items].sort((left, right) => left.rank - right.rank)

  if (ordered.length === 0) {
    lines.push('No similar items found.')

    return lines.join('\n')
  }

  for (const item of ordered) {
    lines.push(`${item.rank}. [${item.kind}] ${displayRef(item)}  ${item.title}`)
    lines.push(`   owner: ${displayOwner(item, teamKeys)}   link: ${item.link}`)
  }

  return lines.join('\n')
}

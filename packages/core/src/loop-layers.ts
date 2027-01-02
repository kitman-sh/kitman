import type { AgentSandboxNetwork } from './agent-sandbox-policy'
import type { AgentFallback } from './loop'
import type { RoutingRole, WorkDomain } from './model-routing'
import type { PolicyValue } from './policy'

/** Where a Loop or Agent version lives, nearest first. */
export const LoopLayers = ['team', 'workspace'] as const

export type LoopLayer = (typeof LoopLayers)[number]

export type LayerListings<T> = { readonly [layer in LoopLayer]: readonly T[] }

/** The version an id resolves to: the nearest layer that has it, optionally only below a given layer. */
export const resolveLayered = <T extends { readonly id: string }>(
  id: string,
  listings: LayerListings<T>,
  options: { readonly below?: LoopLayer } = {}
): { readonly layer: LoopLayer; readonly entry: T } | undefined => {
  const from = options.below === undefined ? 0 : LoopLayers.indexOf(options.below) + 1

  for (const layer of LoopLayers.slice(from)) {
    const entry = listings[layer].find(candidate => candidate.id === id)

    if (entry !== undefined) return { layer, entry }
  }

  return undefined
}

export const AgentEfforts = ['low', 'medium', 'high', 'xhigh'] as const

export type AgentEffort = (typeof AgentEfforts)[number]

/** Tools an Agent opts into beyond the base set; each Harness applies what it can. */
export const AgentCapabilities = ['web', 'subagents', 'artifacts', 'browser'] as const

export type AgentCapability = (typeof AgentCapabilities)[number]

/** Whether a harness has an effort control; a StepAttempt on any other harness records its effort as ignored. */
export const harnessTakesEffort = (harness: string) => ['claude', 'codex', 'pi', 'antigravity'].includes(harness)

/** One way to launch a Step; with no Harness it needs the claiming Runner's default. */
export type AgentChoice = Partial<AgentFallback>

/**
 * The fields an Agent version may name; one that extends another replaces these, and merges instructions by section.
 * One that names a Harness and no model drops the inherited model.
 */
export type AgentFields = {
  readonly instructions?: string
  /** Semantic routing role for dynamic model selection. */
  readonly role?: RoutingRole
  /** Inherent work domain for dynamic model selection. */
  readonly domain?: WorkDomain
  readonly harness?: string
  readonly model?: string
  readonly effort?: AgentEffort
  /** Tried in order when a Runner does not offer the Agent's own Harness. */
  readonly fallbacks?: readonly AgentFallback[]
  /** The tool capabilities its Steps get beyond the base tools. */
  readonly tools?: readonly AgentCapability[]
  /** The skills its Steps list; the Run's other Kit skills are loaded by name. */
  readonly skills?: readonly string[]
  readonly network?: AgentSandboxNetwork
  /** The SandboxBackend its Steps require. */
  readonly sandbox?: 'docker'
  /** Switches web search off for its Steps; one that extends it cannot switch it on again. */
  readonly webSearch?: PolicyValue
  /** Runs its Steps with no tools other than Kitman's, no write access to the package cache, and Kitman + provider hosts only. */
  readonly toolless?: boolean
}

export type AgentListing = AgentFields & {
  readonly id: string
  readonly extends?: string
  /** The Kit that declares it. */
  readonly kit?: string
  /** The Kit version id that declares it. */
  readonly kitVersion?: string
}

export type ResolvedAgent = AgentFields & { readonly id: string }

export type AgentFieldLayers = { readonly [field in keyof AgentFields]?: LoopLayer }

/** The Agent entry and Kit version that declared a field. */
export type AgentOrigin = {
  readonly id: string
  readonly layer: LoopLayer
  readonly kit?: string
  readonly kitVersion?: string
}

export type AgentFieldOrigins = { readonly [field in keyof AgentFields]?: AgentOrigin }

export type ResolvedAgentWithProvenance = {
  readonly layer: LoopLayer
  readonly agent: ResolvedAgent
  readonly fieldLayers: AgentFieldLayers
  readonly fieldOrigins: AgentFieldOrigins
  /** Agent ids running from the resolved Agent to its root Agent in the extends chain. */
  readonly extendsChain: readonly string[]
  /** Origin of the resolved leaf Agent entry itself. */
  readonly origin: AgentOrigin
}

/**
 * Matches an Agent against an Agent id using agent-family semantics (shared by `agents.report` and Agent Rules):
 * matches when `agent.id === target`, or (unless `exact`) when `agent.extendsChain` includes `target`.
 */
export const matchesAgentFamily = (
  agent: { readonly id: string; readonly extendsChain: readonly string[] },
  target: string | undefined,
  exact = false
): boolean => {
  if (target === undefined) return true

  if (agent.id === target) return true

  if (exact) return false

  return agent.extendsChain.includes(target)
}

/** A choice from a launch's or an Agent's own fields, naming only what they name. */
const ownChoice = (fields: AgentChoice): AgentChoice => ({
  ...(fields.harness === undefined ? undefined : { harness: fields.harness }),
  ...(fields.model === undefined ? undefined : { model: fields.model }),
  ...(fields.effort === undefined ? undefined : { effort: fields.effort })
})

/** The ways to launch an Agent's Step, in order: its own, then each fallback. */
export const agentChoices = (
  agent: (AgentChoice & Pick<AgentFields, 'fallbacks'>) | undefined
): readonly AgentChoice[] => [
  ownChoice(agent ?? {}),
  ...(agent?.fallbacks ?? []).map(fallback =>
    ownChoice({ ...(agent?.effort === undefined ? undefined : { effort: agent.effort }), ...fallback })
  )
]

/** A launch's choices; one launched before Agents had fallbacks has its own fields as its only choice. */
export const launchChoices = (
  launch: AgentChoice & { readonly choices?: readonly AgentChoice[] }
): readonly AgentChoice[] => launch.choices ?? [ownChoice(launch)]

/** What a Step launches on until a Runner claims it. */
export const firstChoice = (choices: readonly AgentChoice[]): AgentChoice => choices[0] ?? {}

/** The fields a launch takes from its choice. */
export const choiceLaunch = (choice: AgentChoice) => ({
  ...ownChoice(choice),
  ...(choice.effort === undefined || choice.harness === undefined || harnessTakesEffort(choice.harness)
    ? undefined
    : { effortIgnored: true as const })
})

const matchOpeningFence = (line: string): { readonly char: '`' | '~'; readonly length: number } | undefined => {
  const normalized = line.endsWith('\r') ? line.slice(0, -1) : line
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(normalized)

  if (match === null) return undefined
  const fence = match[1] ?? ''
  const info = match[2] ?? ''
  const char = fence[0] === '~' ? '~' : '`'

  if (char === '`' && info.includes('`')) return undefined

  return { char, length: fence.length }
}

const isClosingFence = (line: string, opening: { readonly char: '`' | '~'; readonly length: number }): boolean => {
  const normalized = line.endsWith('\r') ? line.slice(0, -1) : line
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(normalized)

  if (match === null) return false
  const fence = match[1] ?? ''

  return fence[0] === opening.char && fence.length >= opening.length
}

const instructionSections = (instructions: string) => {
  const lines = instructions.split('\n')
  const blocks: string[][] = []
  let current: string[] = []
  let fence: { readonly char: '`' | '~'; readonly length: number } | undefined

  for (const line of lines) {
    if (fence !== undefined) {
      if (isClosingFence(line, fence)) fence = undefined
      current.push(line)
      continue
    }

    const opening = matchOpeningFence(line)

    if (opening !== undefined) {
      fence = opening
      current.push(line)
      continue
    }

    if (line.startsWith('## ') && current.length > 0) {
      blocks.push(current)
      current = [line]
      continue
    }

    current.push(line)
  }

  if (current.length > 0) blocks.push(current)

  const rawBlocks = blocks.map(block => block.join('\n'))
  const preamble = rawBlocks[0]?.startsWith('## ') === true ? '' : (rawBlocks.shift() ?? '')

  return {
    preamble: preamble.trim(),
    sections: rawBlocks.map(section => ({
      heading: section.split('\n', 1)[0]?.trim() ?? '',
      text: section.trim()
    }))
  }
}

export type InstructionMergeMode = 'replace' | 'append'

const appendSectionText = (existing: string, incoming: string): string => {
  const heading = existing.split('\n', 1)[0]?.trim() ?? ''
  const existingBody = existing.slice(heading.length).trim()
  const incomingHeading = incoming.split('\n', 1)[0]?.trim() ?? ''
  const incomingBody = incoming.slice(incomingHeading.length).trim()

  if (incomingBody === '') return existing
  const body = [existingBody, incomingBody].filter(part => part !== '').join('\n\n')

  return body === '' ? heading : `${heading}\n\n${body}`
}

/**
 * Applies a single section patch to `parent`, strictly scoped to `heading` so any `## ` lines inside `body`
 * (fenced or unfenced) stay inside that section rather than replacing or creating other sections.
 */
export const applyInstructionSectionPatch = (
  parent: string,
  heading: string,
  body: string,
  mode: InstructionMergeMode = 'replace'
): string => {
  const normalizedHeading = heading.trim()
  const normalizedBody = body.trim()
  const base = instructionSections(parent)
  const matched = base.sections.some(section => section.heading === normalizedHeading)

  if (mode === 'append' && normalizedBody === '' && matched) return parent

  const sectionText = normalizedBody === '' ? normalizedHeading : `${normalizedHeading}\n\n${normalizedBody}`

  if (!matched)
    return [base.preamble, ...base.sections.map(section => section.text), sectionText]
      .filter(part => part !== '')
      .join('\n\n')

  return [
    base.preamble,
    ...base.sections.map(section => {
      if (section.heading !== normalizedHeading) return section.text

      return mode === 'append' ? appendSectionText(section.text, sectionText) : sectionText
    })
  ]
    .filter(part => part !== '')
    .join('\n\n')
}

/**
 * Merges instructions into `parent` by `## ` heading.
 * - `replace` (default): a named section replaces the parent's, a new one is appended, and text before the first heading replaces the parent's.
 * - `append`: a named section's body is appended to the parent's matching section (or added at the end when absent), and preamble text is appended to the parent's preamble.
 */
export const mergeAgentInstructions = (
  parent: string,
  child: string,
  mode: InstructionMergeMode = 'replace'
): string => {
  const base = instructionSections(parent)
  const own = instructionSections(child)
  const named = new Map(own.sections.map(section => [section.heading, section.text]))
  const inherited = new Set(base.sections.map(section => section.heading))

  const preamble =
    mode === 'append'
      ? [base.preamble, own.preamble].filter(part => part !== '').join('\n\n')
      : own.preamble === ''
        ? base.preamble
        : own.preamble

  return [
    preamble,
    ...base.sections.map(section => {
      const incoming = named.get(section.heading)

      if (incoming === undefined) return section.text

      return mode === 'append' ? appendSectionText(section.text, incoming) : incoming
    }),
    ...own.sections.filter(section => !inherited.has(section.heading)).map(section => section.text)
  ]
    .filter(part => part !== '')
    .join('\n\n')
}

/**
 * Resolves an Agent and the chain it extends into one Agent, keeping the Agent id, layer, Kit, and Kit version that
 * declared each field along with the extends chain from the Agent to its root.
 */
export const resolveAgentWithProvenance = (
  id: string,
  listings: LayerListings<AgentListing>,
  options: { readonly below?: LoopLayer } = {},
  seen: ReadonlySet<string> = new Set()
): ResolvedAgentWithProvenance | undefined => {
  const resolved = resolveLayered(id, listings, options)

  if (resolved === undefined) return undefined
  const key = `${resolved.layer}:${id}`

  if (seen.has(key)) throw new Error(`Agent "${id}" extends itself through a cycle`)
  const { extends: parentId, kit, kitVersion, ...fields } = resolved.entry
  const { id: _id, ...named } = fields

  const origin: AgentOrigin = {
    id,
    layer: resolved.layer,
    ...(kit === undefined ? undefined : { kit }),
    ...(kitVersion === undefined ? undefined : { kitVersion })
  }

  const ownLayers = Object.fromEntries(Object.keys(named).map(field => [field, resolved.layer]))
  const ownOrigins = Object.fromEntries(Object.keys(named).map(field => [field, origin]))

  if (parentId === undefined)
    return {
      layer: resolved.layer,
      agent: fields,
      fieldLayers: ownLayers,
      fieldOrigins: ownOrigins,
      extendsChain: [id],
      origin
    }

  const parent = resolveAgentWithProvenance(
    parentId,
    listings,
    parentId === id ? { below: resolved.layer } : {},
    new Set([...seen, key])
  )

  const instructions =
    parent?.agent.instructions !== undefined && fields.instructions !== undefined
      ? mergeAgentInstructions(parent.agent.instructions, fields.instructions)
      : (fields.instructions ?? parent?.agent.instructions)

  // A layer that changes the Harness without naming a model drops the inherited one, as a fallback with no model uses
  // the Harness's own: another Harness's model would not launch.
  const dropsModel = fields.harness !== undefined && fields.model === undefined

  // A layer that declares non-empty tools without explicitly setting toolless drops inherited toolless so the child
  // actually receives its requested tools.
  const dropsToolless = fields.tools !== undefined && fields.tools.length > 0 && fields.toolless === undefined
  const parentAgent: Partial<ResolvedAgent> = parent?.agent ?? {}
  const parentLayers: AgentFieldLayers = parent?.fieldLayers ?? {}
  const parentOrigins: AgentFieldOrigins = parent?.fieldOrigins ?? {}
  const { model: _model, toolless: _toolless, ...parentAgentRest } = parentAgent
  const { model: _modelLayer, toolless: _toollessLayer, ...parentLayersRest } = parentLayers
  const { model: _modelOrigin, toolless: _toollessOrigin, ...parentOriginsRest } = parentOrigins

  return {
    layer: resolved.layer,
    agent: {
      ...parentAgentRest,
      ...(dropsModel || parentAgent.model === undefined ? undefined : { model: parentAgent.model }),
      ...(dropsToolless || parentAgent.toolless === undefined ? undefined : { toolless: parentAgent.toolless }),
      ...fields,
      id,
      ...(instructions === undefined ? undefined : { instructions })
    },
    fieldLayers: {
      ...parentLayersRest,
      ...(dropsModel || parentLayers.model === undefined ? undefined : { model: parentLayers.model }),
      ...(dropsToolless || parentLayers.toolless === undefined ? undefined : { toolless: parentLayers.toolless }),
      ...ownLayers
    },
    fieldOrigins: {
      ...parentOriginsRest,
      ...(dropsModel || parentOrigins.model === undefined ? undefined : { model: parentOrigins.model }),
      ...(dropsToolless || parentOrigins.toolless === undefined ? undefined : { toolless: parentOrigins.toolless }),
      ...ownOrigins
    },
    extendsChain: [id, ...(parent?.extendsChain ?? [])],
    origin
  }
}

/**
 * Resolves an Agent and the chain it extends into one Agent. An Agent that extends its own id extends the version
 * below its layer, as a fork does.
 */
export const resolveAgent = (
  id: string,
  listings: LayerListings<AgentListing>,
  options: { readonly below?: LoopLayer } = {},
  seen: ReadonlySet<string> = new Set()
): { readonly layer: LoopLayer; readonly agent: ResolvedAgent; readonly fieldLayers: AgentFieldLayers } | undefined => {
  const resolved = resolveAgentWithProvenance(id, listings, options, seen)

  return resolved === undefined
    ? undefined
    : { layer: resolved.layer, agent: resolved.agent, fieldLayers: resolved.fieldLayers }
}

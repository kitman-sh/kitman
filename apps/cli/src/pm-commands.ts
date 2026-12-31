import { createId } from '@kitman/core/id'
import type { EntityRef } from '@kitman/core'
import { narratedPmFactParts, narratePmFacts, pmFactDetails } from '@kitman/core/narration'
import * as RuntimeType from '@kitman/core/runtime-type'
import { tokenCountWords } from '@kitman/core/tokens'
import type { KitmanEffectClient, PmRunStarted, PmShow, PmTokens } from '@kitman-sh/sdk/effect'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import { activeWorkspaceId, clientFor, firstWait, parseCommand, requiredSessionForApi, resolveApiUrl } from './commands'
import { attachConversation } from './converse-attach'
import { CliError } from './errors'
import { printJson } from './output'
import { terminalText } from './terminal-text'

const usage =
  'Use kitman pm <vision|mission> to talk to its PM, kitman pm show <vision|mission> [--limit <n>] [--cursor <cursor>], kitman pm on <vision|mission>, kitman pm off <vision|mission> or kitman pm shape <vision>'

type Subject = { readonly kind: 'Vision' | 'Mission'; readonly id: string; readonly name: string }

const matches = (item: { readonly id: string; readonly name: string }, ref: string) =>
  item.id === ref || item.name.toLowerCase() === ref.toLowerCase()

/** The one Vision or Mission `named` names, by id or name; a name both have is named by id instead. */
const subjectNamed = (client: KitmanEffectClient, workspaceId: string, named: string) =>
  Effect.gen(function* () {
    const ref = named.trim()

    const [visions, missions] = yield* Effect.all([client.listVisions(workspaceId), client.listMissions(workspaceId)], {
      concurrency: 'unbounded'
    })

    const found: Subject[] = [
      ...visions.items.filter(vision => matches(vision, ref)).map(vision => ({ kind: 'Vision' as const, ...vision })),
      ...missions.items
        .filter(mission => matches(mission, ref))
        .map(mission => ({ kind: 'Mission' as const, ...mission }))
    ]

    const [subject] = found

    if (subject === undefined) return yield* new CliError({ message: `No Vision or Mission named ${ref}` })

    if (found.length > 1)
      return yield* new CliError({
        message: `More than one Vision or Mission is named ${ref}: ${found.map(item => `${item.kind} ${item.name} (${item.id})`).join(', ')}; name one by its id`
      })

    return subject
  })

const tokenWords = (tokens: PmTokens) =>
  `${tokenCountWords(tokens.input)} input, ${tokenCountWords(tokens.output)} output, ${tokenCountWords(tokens.cached)} cached`

export const pmInterruptionsLine = ({ asked, rated, mine }: NonNullable<PmShow['interruptions']>) =>
  `PM interruptions: ${asked} asked, ${rated} rated, ${mine} of ${rated} yours`

const failureWords = ({ runId, summary }: NonNullable<PmShow['actions']['items'][number]['failure']>) =>
  terminalText(
    [runId === undefined ? undefined : `Child Run ${runId}`, summary].filter(part => part !== undefined).join(': ')
  )

const failureLines = (failure: PmShow['actions']['items'][number]['failure']) => {
  const words = failure === undefined ? '' : failureWords(failure)

  return words === '' ? [] : [`    Original failure: ${words}`]
}

/** An older server, and an action from before facts, tell it in a composed reason. */
const actionWords = ({ fact, refs, reason }: PmShow['actions']['items'][number]) => {
  if (fact === undefined) return reason

  if (fact.kind === 'legacy') return fact.text

  return terminalText([narratePmFacts([{ fact, refs: refs ?? [] }]), reason].filter(part => part !== '').join(': '))
}

const detailLines = ({ fact, reason, failure }: PmShow['actions']['items'][number]) =>
  fact === undefined || fact.kind === 'legacy'
    ? []
    : pmFactDetails(fact, [reason, failure?.summary]).map(detail => `    Details: ${terminalText(detail)}`)

/** The command that opens what an action names; undefined when there is none or its reader may not open it. */
const openCommand = (ref: EntityRef) => {
  if (ref.name === null) return undefined

  switch (ref.kind) {
    case 'task':
      return `kitman task show ${ref.key}`
    case 'run':
      return `kitman run show ${ref.id}`
    case 'mission':
      return `kitman mission show ${ref.id}`
    case 'vision':
      return `kitman pm show ${ref.id}`
    case 'runner':
      return `kitman runner show ${ref.id}`
    default:
      return undefined
  }
}

const openLines = ({ fact, refs }: PmShow['actions']['items'][number]) => {
  if (fact === undefined || fact.kind === 'legacy') return []

  const commands = narratedPmFactParts({ fact, refs: refs ?? [] })
    .map(part => (RuntimeType.isString(part) ? undefined : openCommand(part.ref)))
    .filter(command => command !== undefined)

  return commands.length === 0 ? [] : [`    Open: ${terminalText([...new Set(commands)].join(', '))}`]
}

const versionWords = (version: string | undefined) => version ?? 'an unversioned build'

const runVersionLine = (run: NonNullable<PmShow['runs']>[number]) =>
  terminalText(
    `  ${run.missionId === undefined ? 'PM Run' : `Child Run for Mission ${run.missionId}`} ${run.runId}: ${run.loop} ${versionWords(run.version)}${
      run.behind
        ? ` (behind: ${versionWords(run.latestVersion)} is released; ${run.heldBack === undefined ? 'it moves at its next turn' : `held back: ${run.heldBack}`})`
        : ''
    }`
  )

const ageWords = (seconds: number) => {
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)

  return hours === 0 ? `${minutes}m` : `${hours}h ${minutes % 60}m`
}

const undrivenMissionLines = (missions: PmShow['undrivenMissions']) =>
  missions === undefined || missions.length === 0
    ? []
    : [
        'Active Missions with no running PM:',
        ...missions.map(({ missionId, name, since }) => terminalText(`  ${name} (${missionId}): since ${since}`))
      ]

const lapsedTurnLines = (turns: PmShow['lapsedTurns']) =>
  turns === undefined || turns.length === 0
    ? []
    : [
        'Questions whose PM turn lapsed unanswered, now with people:',
        ...turns.map(
          turn =>
            `  ${turn.lapsedAt}  question ${turn.questionId} of run ${turn.runId}: lapsed after ${ageWords(turn.ageSeconds)}`
        )
      ]

/**
 * What `kitman pm show` prints: the PM's state, the active Missions with no running PM, its Runs' Loop
 * versions, its spend, its PM interruptions, its actions newest first and the Questions whose turn lapsed.
 */
export const pmShowLines = (subject: { readonly kind: string; readonly name: string }, pm: PmShow) => {
  const { spend } = pm
  const unreported = spend.unreportedAttempts === 1 ? '1 Step attempt' : `${spend.unreportedAttempts} Step attempts`

  return [
    `PM of ${subject.kind} ${subject.name}: ${pm.state}${pm.runId === null ? '' : ` (Run ${pm.runId})`}`,
    ...undrivenMissionLines(pm.undrivenMissions),
    ...(pm.runs === undefined || pm.runs.length === 0 ? [] : ['Loop versions:', ...pm.runs.map(runVersionLine)]),
    `Spend: ${tokenWords(spend.tokens)}${spend.unreportedAttempts > 0 ? `; incomplete: ${unreported} reported no tokens` : ''}`,
    `Tasks released while a PM was on: ${spend.releasedTasks}`,
    ...(pm.interruptions === undefined ? [] : [pmInterruptionsLine(pm.interruptions)]),
    `Per released Task: ${
      spend.perTask === 'none yet'
        ? 'none yet'
        : `${tokenWords(spend.perTask)}${spend.perTask.incomplete ? ' (incomplete)' : ''}`
    }`,
    pm.actions.items.length === 0 ? 'Actions: none' : 'Actions:',
    ...pm.actions.items.flatMap(action => [
      `  ${action.at}  ${action.kind}  ${action.subject.type} ${action.subject.id}: ${actionWords(action)}`,
      ...openLines(action),
      ...detailLines(action),
      ...failureLines(action.failure)
    ]),
    ...(pm.actions.nextCursor === undefined
      ? []
      : [`More: repeat this command with --cursor ${pm.actions.nextCursor}`]),
    ...lapsedTurnLines(pm.lapsedTurns)
  ]
}

/** `--cursor <cursor>` taken out of the arguments, which the shared parser does not read. */
const withoutCursor = (args: readonly string[]) => {
  const at = args.indexOf('--cursor')

  if (at === -1) return { args, cursor: undefined }

  const cursor = args[at + 1]

  return { args: [...args.slice(0, at), ...args.slice(at + 2)], cursor: cursor?.startsWith('--') ? undefined : cursor }
}

/** `kitman pm <vision|mission>`: starts a talk-to-pm Run about the subject and attaches this terminal to its conversation. */
const talkToPm = (apiUrl: string, client: KitmanEffectClient, workspaceId: string, subject: Subject) =>
  Effect.gen(function* () {
    const started = yield* client.startRun({
      workspaceId,
      loop: 'talk-to-pm',
      input: subject.kind === 'Vision' ? { visionId: subject.id } : { missionId: subject.id }
    })

    const runId = started.run.id

    yield* Console.log(`Started Run ${runId} to talk to the PM of ${subject.kind} ${subject.name}`)

    const wait = yield* firstWait(client, runId)

    if (wait === 'conversation')
      return yield* attachConversation({ client, apiUrl, workspaceId, runId, takeOver: false })

    if (wait === 'pending')
      return yield* Console.log(`Run ${runId} has yet to open its conversation; attach with kitman run attach ${runId}`)

    return yield* new CliError({ message: `Run ${runId} did not open a conversation; see kitman run show ${runId}` })
  })

/**
 * `kitman pm <vision|mission>` talks to its PM, also when the subject is named on, off, show or shape.
 * `kitman pm show|on|off <vision|mission>`: shows, or turns a Vision's or standalone Mission's PM on or off, as the person signed in.
 * `kitman pm shape <vision>` asks the Vision's PM to shape.
 */
export function pmCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const paging = withoutCursor(args)
    const command = parseCommand(paging.args)
    const [named, ...extra] = command.args

    const subcommands = ['on', 'off', 'show', 'shape']

    if (args.includes('--cursor') && (command.action !== 'show' || paging.cursor === undefined))
      return yield* new CliError({ message: usage })

    const talks = command.action !== undefined && (!subcommands.includes(command.action) || named === undefined)

    if (talks) {
      if (named !== undefined) return yield* new CliError({ message: usage })

      const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
      const client = yield* clientFor(apiUrl, yield* requiredSessionForApi(apiUrl))
      const workspaceId = yield* activeWorkspaceId(command.flags)

      return yield* talkToPm(apiUrl, client, workspaceId, yield* subjectNamed(client, workspaceId, command.action))
    }

    if (
      (command.action !== 'on' &&
        command.action !== 'off' &&
        command.action !== 'show' &&
        command.action !== 'shape') ||
      named === undefined ||
      extra.length > 0
    )
      return yield* new CliError({ message: usage })

    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const client = yield* clientFor(apiUrl, yield* requiredSessionForApi(apiUrl))
    const workspaceId = yield* activeWorkspaceId(command.flags)
    const subject = yield* subjectNamed(client, workspaceId, named)

    if (command.action === 'shape') {
      if (subject.kind !== 'Vision')
        return yield* new CliError({ message: `Only a Vision's PM shapes; ${subject.name} is a Mission` })

      const asked = yield* client.requestVisionPmProposals(workspaceId, subject.id)

      if (command.flags.json) return yield* printJson(asked)

      return yield* Console.log(`Asked the PM of Vision ${subject.name} to shape`)
    }

    if (command.action === 'show') {
      const page = {
        ...(paging.cursor === undefined ? undefined : { cursor: paging.cursor }),
        ...(command.flags.limit === undefined ? undefined : { limit: command.flags.limit })
      }

      const shown =
        subject.kind === 'Vision'
          ? yield* client.showVisionPm(workspaceId, subject.id, page)
          : yield* client.showMissionPm(workspaceId, subject.id, page)

      if (command.flags.json) return yield* printJson(shown)

      return yield* Console.log(pmShowLines(subject, shown).join('\n'))
    }

    const pm: PmRunStarted =
      command.action === 'on'
        ? subject.kind === 'Vision'
          ? yield* client.startVisionPm(workspaceId, subject.id, { idempotencyKey: createId() })
          : yield* client.startMissionPm(workspaceId, subject.id, { idempotencyKey: createId() })
        : subject.kind === 'Vision'
          ? yield* client.stopVisionPm(workspaceId, subject.id)
          : yield* client.stopMissionPm(workspaceId, subject.id)

    if (command.flags.json) return yield* printJson(pm)

    return yield* Console.log(
      command.action === 'on'
        ? `PM on for ${subject.kind} ${subject.name}: Run ${pm.runId}`
        : `PM off for ${subject.kind} ${subject.name}: Run ${pm.runId} ${pm.status}`
    )
  })
}

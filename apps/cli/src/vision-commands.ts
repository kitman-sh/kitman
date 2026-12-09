import type { KitmanEffectClient, Measure, MeasureAdd } from '@kitman-sh/sdk/effect'
import * as Console from 'effect/Console'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import { activeWorkspaceId, clientFor, parseCommand, requiredSessionForApi, resolveApiUrl } from './commands'
import { CliError } from './errors'
import { printJson } from './output'

const measureOptions = ['--unit', '--direction', '--target', '--baseline', '--source', '--at'] as const

type MeasureOption = (typeof measureOptions)[number]

const isMeasureOption = (arg: string): arg is MeasureOption => measureOptions.some(option => option === arg)

const measureSources = ['recorded', 'build_finish_rate', 'task_lead_time', 'open_bugs', 'released_tasks'] as const

const sourceNamed = (given: string) => measureSources.find(source => source === given)

/** Takes the measure options out of the arguments, leaving the rest for the common parser. */
const measureOptionsOf = (args: readonly string[]) => {
  const options = new Map<MeasureOption, string>()
  const rest: string[] = []

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ''

    if (!isMeasureOption(arg)) {
      rest.push(arg)
      continue
    }

    const value = args[++index]

    if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`)

    if (options.has(arg)) throw new Error(`${arg} is given twice`)
    options.set(arg, value)
  }

  return { options, rest }
}

const optionsOf: Record<'list' | 'add' | 'record', readonly MeasureOption[]> = {
  list: [],
  add: ['--unit', '--direction', '--target', '--baseline', '--source'],
  record: ['--at']
}

const operandsOf = { list: [], add: ['name'], record: ['measure', 'value'] } as const

const TimePattern = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?(Z|[+-]\d{2}:\d{2})?$/i

/** A calendar time such as 2026-10-16T09:00, local unless it names a zone; none for one no calendar has. */
const timeOf = (given: string) => {
  const match = TimePattern.exec(given.trim())

  if (match === null) return undefined

  const [year = 0, month = 0, day = 0, hour, minute, second] = match.slice(1, 7).map(part => Number(part ?? 0))
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0

  if (day < 1 || day > days) return undefined

  if ((hour ?? 0) > 23 || (minute ?? 0) > 59 || (second ?? 0) > 59) return undefined

  const time = Date.parse(match[4] === undefined ? `${given.trim()}T00:00` : given.trim())

  return Number.isNaN(time) ? undefined : time
}

/** The one item `given` names: by id, else by exact name, else by the only name that matches ignoring case. */
const oneNamed = <Item extends { readonly id: string; readonly name: string }>(
  items: readonly Item[],
  given: string,
  missing: string,
  noun: string
) => {
  const ref = given.trim()
  const byId = items.find(item => item.id === ref)

  if (byId !== undefined) return Effect.succeed(byId)

  const exact = items.filter(item => item.name === ref)
  const named = exact.length > 0 ? exact : items.filter(item => item.name.toLowerCase() === ref.toLowerCase())

  if (named.length === 1 && named[0] !== undefined) return Effect.succeed(named[0])

  return Effect.fail(
    new CliError({
      message:
        named.length === 0
          ? missing
          : `More than one ${noun} is named ${ref}: ${named.map(item => `${item.name} (${item.id})`).join(', ')}; name one by its id`
    })
  )
}

const numberOf = (name: string, given: string) => {
  const value = Number(given)

  return given.trim() === '' || !Number.isFinite(value)
    ? Effect.fail(new CliError({ message: `${name} must be a number, such as 42 or 0.5` }))
    : Effect.succeed(value)
}

export const visionNamed = (client: KitmanEffectClient, workspaceId: string, named: string) =>
  Effect.flatMap(client.listVisions(workspaceId), visions =>
    oneNamed(visions.items, named, `No Vision named ${named.trim()}`, 'Vision')
  )

const directionWords = { up: 'higher is better', down: 'lower is better' } as const

const measureLine = (measure: Measure) =>
  [
    `${measure.name}: ${measure.latest === undefined ? 'no value yet' : `${measure.latest.value} ${measure.unit}`.trim()}`,
    `target ${measure.target}`,
    directionWords[measure.direction],
    ...(measure.baseline === undefined ? [] : [`baseline ${measure.baseline}`]),
    ...(measure.source === 'recorded' ? [] : [`recorded by Kitman (${measure.source})`]),
    `${measure.values.length} value${measure.values.length === 1 ? '' : 's'} since active`
  ].join(', ')

const usage =
  'Use kitman vision measure list <vision> | add <vision> <name> (--unit <unit> --direction up|down | --source <catalog key>) --target <number> [--baseline <number>] | record <vision> <measure> <value> [--at <time>]'

export function visionCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const { options, rest } = yield* Effect.try({
      try: () => measureOptionsOf(args),
      catch: error => new CliError({ message: error instanceof Error ? error.message : String(error) })
    })

    const command = parseCommand(rest)

    if (command.action !== 'measure')
      return yield* new CliError({ message: `Unknown vision command: ${command.action}` })

    const [action, named, ...operands] = command.args

    if (named === undefined || (action !== 'list' && action !== 'add' && action !== 'record'))
      return yield* new CliError({ message: usage })

    const unused = [...options.keys()].find(option => !optionsOf[action].includes(option))

    if (unused !== undefined)
      return yield* new CliError({ message: `${unused} does not apply to kitman vision measure ${action}` })

    if (operands.length !== operandsOf[action].length) return yield* new CliError({ message: usage })

    if (action === 'list') {
      const { client, workspaceId, vision } = yield* visionOf(command, named)
      const list = yield* client.listVisionMeasures(workspaceId, vision.id)

      if (command.flags.json) return yield* printJson(list)

      return yield* Console.log(
        list.items.length === 0 ? `${vision.name} has no measures` : list.items.map(measureLine).join('\n')
      )
    }

    if (action === 'add') {
      const [name] = operands
      const unit = options.get('--unit')
      const direction = options.get('--direction')
      const target = options.get('--target')
      const baseline = options.get('--baseline')
      const sourceGiven = options.get('--source')
      const source = sourceGiven === undefined ? undefined : sourceNamed(sourceGiven)

      if (sourceGiven !== undefined && source === undefined)
        return yield* new CliError({ message: `--source must be one of ${measureSources.join(', ')}` })

      const catalog = source !== undefined && source !== 'recorded'

      if (
        name === undefined ||
        (!catalog && unit === undefined) ||
        (direction === undefined ? !catalog : direction !== 'up' && direction !== 'down') ||
        target === undefined
      )
        return yield* new CliError({ message: usage })

      const measure: MeasureAdd = {
        name,
        ...(unit === undefined ? undefined : { unit }),
        ...(direction === 'up' || direction === 'down' ? { direction } : undefined),
        target: yield* numberOf('--target', target),
        ...(baseline === undefined ? undefined : { baseline: yield* numberOf('--baseline', baseline) }),
        ...(source === undefined ? undefined : { source })
      }

      const { client, workspaceId, vision } = yield* visionOf(command, named)
      const added = yield* client.addVisionMeasure(workspaceId, vision.id, measure)

      if (command.flags.json) return yield* printJson(added)

      return yield* Console.log(`Added to ${vision.name}: ${measureLine(added)}`)
    }

    const [measureRef = '', given = ''] = operands
    const value = yield* numberOf('value', given)
    const at = options.get('--at')
    const atTime = at === undefined ? undefined : timeOf(at)

    if (at !== undefined && atTime === undefined)
      return yield* new CliError({ message: '--at requires a calendar time, such as 2026-10-16T09:00' })

    const { client, workspaceId, vision } = yield* visionOf(command, named)

    const measure = yield* oneNamed(
      (yield* client.listVisionMeasures(workspaceId, vision.id)).items,
      measureRef,
      `${vision.name} has no measure named ${measureRef.trim()}`,
      'measure'
    )

    const recording = yield* client.recordVisionMeasure(workspaceId, vision.id, measure.id, {
      value,
      ...(atTime === undefined ? undefined : { at: DateTime.formatIso(DateTime.makeUnsafe(atTime)) })
    })

    if (command.flags.json) return yield* printJson(recording)

    const { recorded, measure: after } = recording
    const latest = after.latest

    const stillLatest =
      latest === undefined || (latest.at === recorded.at && latest.recordedAt === recorded.recordedAt)
        ? ''
        : `; ${`${latest.value} ${after.unit}`.trim()} is still the latest`

    return yield* Console.log(
      `Recorded ${`${recorded.value} ${after.unit}`.trim()} for ${after.name} as at ${recorded.at}${stillLatest}`
    )
  })
}

const visionOf = (command: ReturnType<typeof parseCommand>, named: string) =>
  Effect.gen(function* () {
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const client = yield* clientFor(apiUrl, yield* requiredSessionForApi(apiUrl))
    const workspaceId = yield* activeWorkspaceId(command.flags)

    return { client, workspaceId, vision: yield* visionNamed(client, workspaceId, named) }
  })

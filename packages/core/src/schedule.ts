import * as Schema from 'effect/Schema'
import { guard } from './schema'
import * as DateTime from 'effect/DateTime'
import * as Option from 'effect/Option'
import { canonicalSha256 } from './loop-version'
import type { TriggerIngress } from './trigger-dispatch'
import { LoopDataSchemaRef } from './loop'
import { SafeJson } from './run'

const ScheduleFrequency = ['daily', 'weekly'] as const

type ScheduleFrequency = (typeof ScheduleFrequency)[number]

export const ScheduleMisfirePolicies = ['skip', 'fire_once', 'catch_up'] as const

export type ScheduleMisfirePolicy = (typeof ScheduleMisfirePolicies)[number]

export const ScheduleOverlapPolicies = ['allow', 'skip', 'coalesce'] as const

export type ScheduleOverlapPolicy = (typeof ScheduleOverlapPolicies)[number]

export const ScheduleVersionStatuses = ['draft', 'published', 'disabled', 'archived'] as const

const ScheduleDispositions = [
  'on_time',
  'catch_up',
  'catch_up_bounded',
  'misfire_skipped',
  'dst_gap_skipped',
  'overlap_skipped',
  'overlap_coalesced'
] as const

export type ScheduleDisposition = (typeof ScheduleDispositions)[number]

const ScheduleCalendarRule = Schema.Struct({
  frequency: Schema.Literals(ScheduleFrequency),
  hour: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(23)),
  minute: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(59)),
  second: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(59))),
  daysOfWeek: Schema.optionalKey(
    Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(6))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(7)
    )
  )
})

/** Five cron fields: minute, hour, day of month, month and day of week, read in the Schedule's timezone. */
const ScheduleCronRule = Schema.Struct({
  cron: Schema.String.check(
    Schema.isMinLength(9),
    Schema.isMaxLength(200),
    Schema.isPattern(new RegExp('^[0-9*,/-]+( [0-9*,/-]+){4}$', 'u'))
  )
})

export const ScheduleRule = Schema.Union([ScheduleCalendarRule, ScheduleCronRule])

export type ScheduleRule = (typeof ScheduleRule)['Type']

type ScheduleCalendarRule = (typeof ScheduleCalendarRule)['Type']

const cronBounds = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7]
] as const

/** The values one cron field takes, or undefined when it is malformed or out of range. */
function cronField(field: string, [min, max]: readonly [number, number]): ReadonlySet<number> | undefined {
  const values = new Set<number>()

  for (const part of field.split(',')) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part)

    if (match === null) return undefined
    const from = match[1] === '*' ? min : Number(match[2])

    const to =
      match[1] === '*' ? max : match[3] === undefined ? (match[4] === undefined ? from : max) : Number(match[3])

    const step = match[4] === undefined ? 1 : Number(match[4])

    if (from < min || to > max || from > to || step < 1) return undefined

    for (let value = from; value <= to; value += step) values.add(value)
  }

  return values
}

function parseCron(cron: string) {
  const fields = cron.split(' ')

  const [minutes, hours, days, months, weekdays] = fields.map((field, index) =>
    cronField(field, cronBounds[index] ?? [0, 0])
  )

  if (fields.length !== 5 || !minutes || !hours || !days || !months || !weekdays) return undefined

  return {
    minutes,
    hours,
    days,
    months,
    weekdays: new Set([...weekdays].map(value => value % 7)),
    dayRestricted: !(fields[2] ?? '').startsWith('*'),
    weekdayRestricted: !(fields[4] ?? '').startsWith('*')
  }
}

/** Whether `value` is a Schedule rule: a calendar rule, or cron whose every field is in range. */
export function isScheduleRule(value: unknown): value is ScheduleRule {
  return guard(ScheduleRule)(value) && (!('cron' in value) || parseCron(value.cron) !== undefined)
}

/** The local times `rule` fires on `date`. */
function timesOn(rule: ScheduleRule, date: string): readonly string[] {
  if (!('cron' in rule)) {
    if (rule.frequency === 'weekly' && !(rule.daysOfWeek ?? []).includes(dayOfWeek(date))) return []

    return [localTime(rule)]
  }

  const cron = parseCron(rule.cron)

  if (cron === undefined || !cron.months.has(Number(date.slice(5, 7)))) return []
  const byDay = cron.days.has(Number(date.slice(8, 10)))
  const byWeekday = cron.weekdays.has(dayOfWeek(date))

  // As cron does: either day field matches when neither starts with `*`, and both must otherwise.
  const fires = cron.dayRestricted && cron.weekdayRestricted ? byDay || byWeekday : byDay && byWeekday

  if (!fires) return []
  const ascending = (values: ReadonlySet<number>) => [...values].sort((left, right) => left - right)

  return ascending(cron.hours).flatMap(hour =>
    ascending(cron.minutes).map(minute => `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00`)
  )
}

const weekdayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const

const mostTimesInWords = 4

const inWords = new Intl.ListFormat('en-GB', { type: 'conjunction' })

const ordinals = new Intl.PluralRules('en', { type: 'ordinal' })

const ordinalSuffixes = { zero: 'th', one: 'st', two: 'nd', few: 'rd', many: 'th', other: 'th' }

const ordinal = (value: number) => `${value}${ordinalSuffixes[ordinals.select(value)]}`

/** "Every Monday", from days of the week where 0 is Sunday. */
const weekdaysText = (days: Iterable<number>) => {
  const mondayFirst = [...new Set(days)].sort((left, right) => ((left + 6) % 7) - ((right + 6) % 7))

  if (mondayFirst.length === 7) return 'Every day'

  if (mondayFirst.join() === '1,2,3,4,5') return 'Every weekday'

  return `Every ${inWords.format(mondayFirst.map(day => weekdayNames[day] ?? ''))}`
}

const cronText = (rule: { readonly cron: string }) => {
  const asWritten = `On cron ${rule.cron}`
  const cron = parseCron(rule.cron)

  if (cron === undefined || cron.months.size < 12) return asWritten
  const minutes = [...cron.minutes].sort((left, right) => left - right)
  const everyDate = !cron.dayRestricted && cron.days.size === 31
  const everyWeekday = !cron.weekdayRestricted && cron.weekdays.size === 7

  if (everyDate && everyWeekday && cron.hours.size === 24 && minutes.length === 1)
    return `Every hour at :${String(minutes[0]).padStart(2, '0')}`

  if ((!everyDate && !everyWeekday) || cron.hours.size * minutes.length > mostTimesInWords) return asWritten

  const days = everyDate
    ? weekdaysText(cron.weekdays)
    : `On the ${inWords.format([...cron.days].sort((left, right) => left - right).map(ordinal))} of every month`

  const times = [...cron.hours]
    .sort((left, right) => left - right)
    .flatMap(hour => minutes.map(minute => localTime({ hour, minute }).slice(0, 5)))

  return `${days} at ${inWords.format(times)}`
}

/** A rule in words, at its own timezone's times: "Every Monday at 09:00". A cron rule too involved for that stays as written. */
export function scheduleRuleText(rule: ScheduleRule): string {
  if ('cron' in rule) return cronText(rule)
  const named = rule.daysOfWeek ?? []

  if (rule.frequency === 'weekly' && named.length === 0) return 'Never: it names no day'
  const days = rule.frequency === 'daily' ? 'Every day' : weekdaysText(named)

  return `${days} at ${rule.second ? localTime(rule) : localTime(rule).slice(0, 5)}`
}

export const ScheduleVersion = Schema.Struct({
  contractVersion: Schema.Literal('schedule.v1'),
  id: Schema.String.check(Schema.isMinLength(1)),
  scheduleId: Schema.String.check(Schema.isMinLength(1)),
  workspaceId: Schema.String.check(Schema.isMinLength(1)),
  teamId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  /** New versions bind one stable Loop; historical rows may not have a binding. */
  loopId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  /** The repository its Runs work in; none lets admission choose, as for any Run of its Team. */
  repoBindingId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  status: Schema.Literals(ScheduleVersionStatuses),
  timezone: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  rule: ScheduleRule,
  misfirePolicy: Schema.Literals(ScheduleMisfirePolicies),
  overlapPolicy: Schema.Literals(ScheduleOverlapPolicies),
  maxCatchUp: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(200)),
  misfireGraceSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(604800))
  ),
  inputSchemaRef: Schema.optionalKey(LoopDataSchemaRef),
  input: Schema.optionalKey(SafeJson),
  createdAt: Schema.String.check(Schema.isMinLength(1))
})

export type ScheduleVersion = (typeof ScheduleVersion)['Type']

export interface ScheduleCursor {
  readonly lastEvaluatedAt?: string
  readonly lastFireKey?: string
  readonly resourceVersion?: number
}

export function scheduleDefinitionDigest(
  version: Pick<
    ScheduleVersion,
    'timezone' | 'rule' | 'misfirePolicy' | 'overlapPolicy' | 'maxCatchUp' | 'misfireGraceSeconds' | 'loopId'
  > &
    Partial<Pick<ScheduleVersion, 'status' | 'inputSchemaRef' | 'input' | 'name'>>
): string {
  return canonicalSha256({
    ...(version.name === undefined ? undefined : { name: version.name }),
    loopId: version.loopId ?? null,
    status: version.status ?? 'published',
    timezone: version.timezone,
    rule: version.rule,
    misfirePolicy: version.misfirePolicy,
    overlapPolicy: version.overlapPolicy,
    maxCatchUp: version.maxCatchUp,
    misfireGraceSeconds: version.misfireGraceSeconds ?? 0,
    inputSchemaRef: version.inputSchemaRef ?? null,
    input: version.input ?? null
  })
}

interface FireIdentityInput {
  readonly scheduleId: string
  readonly scheduleVersion: number
  readonly bindingId: string
  readonly localDate: string
  readonly localTime: string
  readonly fold: 0 | 1
}

export function fireIdentity(input: FireIdentityInput): string {
  return canonicalSha256({
    kind: 'schedule_fire',
    scheduleId: input.scheduleId,
    scheduleVersion: input.scheduleVersion,
    bindingId: input.bindingId,
    localDate: input.localDate,
    localTime: input.localTime,
    fold: input.fold
  })
}

type LocalParts = {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
  readonly second: number
}

function localParts(value: string): LocalParts {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(value)

  if (match === null) throw new Error(`Invalid local date-time: ${value}`)

  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: Number(match[6])
  }
}

const zones = new Map<string, DateTime.TimeZone.Named>()

/** The named zone for `timezone`, kept so its Intl formatter is built once; throws for an unknown zone. */
function zoneOf(timezone: string): DateTime.TimeZone.Named {
  const cached = zones.get(timezone)

  if (cached !== undefined) return cached
  const created = DateTime.zoneMakeNamedUnsafe(timezone)
  zones.set(timezone, created)

  return created
}

function partsAt(timezone: string, instant: DateTime.DateTime): LocalParts {
  const { year, month, day, hour, minute, second } = DateTime.toParts(DateTime.setZone(instant, zoneOf(timezone)))

  return { year, month, day, hour, minute, second }
}

function sameParts(left: LocalParts, right: LocalParts) {
  return (
    left.year === right.year &&
    left.month === right.month &&
    left.day === right.day &&
    left.hour === right.hour &&
    left.minute === right.minute &&
    left.second === right.second
  )
}

type ResolvedLocalDateTime =
  | { readonly kind: 'gap'; readonly instants: readonly [] }
  | { readonly kind: 'unique'; readonly instants: readonly [Date] }
  | { readonly kind: 'fold'; readonly instants: readonly [Date, Date] }

const resolvedLocalDateTimes = new Map<string, ResolvedLocalDateTime>()

/**
 * Resolve a wall-clock time without silently normalizing gaps or folds. Each Schedule Host tick re-enumerates the days
 * around now for every Schedule, and each resolution costs several Intl calls, so resolutions are kept.
 */
export function resolveLocalDateTime(timezone: string, date: string, time: string): ResolvedLocalDateTime {
  const key = `${timezone} ${date}T${time}`
  const cached = resolvedLocalDateTimes.get(key)

  if (cached !== undefined) return cached

  // ponytail: cleared when full rather than LRU; a tick only revisits the few days around now, so it refills quickly.
  if (resolvedLocalDateTimes.size >= 100_000) resolvedLocalDateTimes.clear()

  const resolved = resolveLocalDateTimeOnce(timezone, date, time)
  resolvedLocalDateTimes.set(key, resolved)

  return resolved
}

function resolveLocalDateTimeOnce(timezone: string, date: string, time: string): ResolvedLocalDateTime {
  const target = localParts(`${date}T${time}`)

  const at = (disambiguation: DateTime.Disambiguation) =>
    DateTime.makeZonedUnsafe(
      { ...target, millisecond: 0 },
      { timeZone: zoneOf(timezone), adjustForTimeZone: true, disambiguation }
    )

  const earlier = at('earlier')

  // A wall-clock time inside a gap resolves to an instant whose local time differs from it.
  if (!sameParts(partsAt(timezone, earlier), target)) return { kind: 'gap', instants: [] }
  const later = at('later')

  if (DateTime.Equivalence(earlier, later)) return { kind: 'unique', instants: [DateTime.toDateUtc(earlier)] }

  return { kind: 'fold', instants: [DateTime.toDateUtc(earlier), DateTime.toDateUtc(later)] }
}

function localKey(value: LocalParts): string {
  return `${value.year.toString().padStart(4, '0')}-${value.month.toString().padStart(2, '0')}-${value.day.toString().padStart(2, '0')}T${value.hour.toString().padStart(2, '0')}:${value.minute.toString().padStart(2, '0')}:${value.second.toString().padStart(2, '0')}`
}

function dateOnlyAt(timezone: string, instant: DateTime.DateTime): string {
  const value = partsAt(timezone, instant)

  return localKey({ ...value, hour: 0, minute: 0, second: 0 }).slice(0, 10)
}

function utcDate(date: string): DateTime.Utc {
  return DateTime.makeUnsafe(`${date}T00:00:00.000Z`)
}

function addDays(date: string, days: number): string {
  return DateTime.formatIsoDateUtc(DateTime.add(utcDate(date), { days }))
}

function dayOfWeek(date: string): number {
  return DateTime.getPartUtc(utcDate(date), 'weekDay')
}

function localTime(rule: Pick<ScheduleCalendarRule, 'hour' | 'minute' | 'second'>): string {
  return `${rule.hour.toString().padStart(2, '0')}:${rule.minute.toString().padStart(2, '0')}:${(rule.second ?? 0).toString().padStart(2, '0')}`
}

export interface ScheduleCandidate {
  readonly fireKey: string
  readonly scheduleId: string
  readonly scheduleVersion: number
  readonly bindingId: string
  readonly timezone: string
  readonly localDate: string
  readonly localTime: string
  readonly fold: 0 | 1
  readonly scheduledAt?: string
  readonly resolution: 'unique' | 'fold' | 'gap'
}

/**
 * Create one explicit test occurrence without advancing or colliding with the
 * Schedule's normal calendar binding. Repeating a request with the same key
 * produces the same durable Event identity.
 */
export function scheduleTestCandidate(input: {
  readonly version: ScheduleVersion
  readonly idempotencyKey: string
  readonly requestedAt: string
}): ScheduleCandidate {
  const parsed = DateTime.make(input.requestedAt)

  if (Option.isNone(parsed)) throw new Error('Invalid Schedule test instant')
  const instant = DateTime.toUtc(parsed.value)
  const instantMillis = DateTime.toEpochMillis(instant)
  const local = partsAt(input.version.timezone, instant)
  const localDate = localKey({ ...local, hour: 0, minute: 0, second: 0 }).slice(0, 10)
  const localTime = localKey({ ...local, year: 2000, month: 1, day: 1 }).slice(11)
  const resolved = resolveLocalDateTime(input.version.timezone, localDate, localTime)
  const fold: 0 | 1 = resolved.instants.findIndex(value => value.getTime() === instantMillis) === 1 ? 1 : 0

  const bindingId = canonicalSha256({
    kind: 'schedule_test_binding',
    scheduleVersionId: input.version.id,
    idempotencyKey: input.idempotencyKey
  })

  return {
    fireKey: canonicalSha256({ kind: 'schedule_test_fire', bindingId, requestedAt: DateTime.formatIso(instant) }),
    scheduleId: input.version.scheduleId,
    scheduleVersion: input.version.version,
    bindingId,
    timezone: input.version.timezone,
    localDate,
    localTime,
    fold,
    scheduledAt: DateTime.formatIso(instant),
    resolution: resolved.instants.length === 2 ? 'fold' : 'unique'
  }
}

/** Enumerate deterministic local-time candidates. Fold candidates are deliberately separate fires. */
export function enumerateScheduleCandidates(input: {
  readonly version: ScheduleVersion
  readonly bindingId: string
  readonly from: string
  readonly to: string
}): readonly ScheduleCandidate[] {
  const parsedFrom = DateTime.make(input.from)
  const parsedTo = DateTime.make(input.to)

  if (Option.isNone(parsedFrom) || Option.isNone(parsedTo)) return []
  const from = parsedFrom.value
  const to = parsedTo.value

  if (DateTime.isGreaterThanOrEqualTo(from, to)) return []
  const fromMillis = DateTime.toEpochMillis(from)
  const toMillis = DateTime.toEpochMillis(to)
  const firstDate = addDays(dateOnlyAt(input.version.timezone, from), -1)
  const lastDate = addDays(dateOnlyAt(input.version.timezone, to), 1)
  const fromLocal = localKey(partsAt(input.version.timezone, from))
  const toLocal = localKey(partsAt(input.version.timezone, to))
  const output: ScheduleCandidate[] = []

  for (let date = firstDate; date <= lastDate; date = addDays(date, 1))
    for (const time of timesOn(input.version.rule, date)) {
      const resolved = resolveLocalDateTime(input.version.timezone, date, time)
      const instants = resolved.instants

      if (instants.length === 0) {
        if (
          localKey({ ...localParts(`${date}T${time}`) }) < fromLocal ||
          localKey({ ...localParts(`${date}T${time}`) }) >= toLocal
        )
          continue

        const fireKey = fireIdentity({
          scheduleId: input.version.scheduleId,
          scheduleVersion: input.version.version,
          bindingId: input.bindingId,
          localDate: date,
          localTime: time,
          fold: 0
        })

        output.push({
          fireKey,
          scheduleId: input.version.scheduleId,
          scheduleVersion: input.version.version,
          bindingId: input.bindingId,
          timezone: input.version.timezone,
          localDate: date,
          localTime: time,
          fold: 0,
          resolution: 'gap'
        })
        continue
      }

      instants.forEach((instant, index) => {
        if (instant.getTime() < fromMillis || instant.getTime() >= toMillis) return
        const fold: 0 | 1 = instants.length === 2 && index === 1 ? 1 : 0
        output.push({
          fireKey: fireIdentity({
            scheduleId: input.version.scheduleId,
            scheduleVersion: input.version.version,
            bindingId: input.bindingId,
            localDate: date,
            localTime: time,
            fold
          }),
          scheduleId: input.version.scheduleId,
          scheduleVersion: input.version.version,
          bindingId: input.bindingId,
          timezone: input.version.timezone,
          localDate: date,
          localTime: time,
          fold,
          scheduledAt: instant.toISOString(),
          resolution: instants.length === 2 ? 'fold' : 'unique'
        })
      })
    }

  return output.sort((left, right) =>
    (left.scheduledAt ?? `${left.localDate}T${left.localTime}`).localeCompare(
      right.scheduledAt ?? `${right.localDate}T${right.localTime}`
    )
  )
}

export interface ScheduleDecision extends ScheduleCandidate {
  readonly disposition: ScheduleDisposition
  readonly shouldIngress: boolean
}

/** Epoch milliseconds of a timestamp; NaN when it does not parse, so every comparison with it is false. */
function epochMillis(timestamp: string): number {
  return Option.match(DateTime.make(timestamp), { onNone: () => Number.NaN, onSome: DateTime.toEpochMillis })
}

export function planSchedule(input: {
  readonly version: ScheduleVersion
  readonly candidates: readonly ScheduleCandidate[]
  readonly now: string
  readonly cursor: ScheduleCursor
  readonly activeBindingRuns?: ReadonlySet<string>
}): readonly ScheduleDecision[] {
  const now = epochMillis(input.now)
  const decisions: ScheduleDecision[] = []
  const activeBindingRuns = new Set(input.activeBindingRuns)
  let catchUpCount = 0
  let firedOnce = false

  for (const candidate of input.candidates) {
    if (candidate.resolution === 'gap') {
      decisions.push({ ...candidate, disposition: 'dst_gap_skipped', shouldIngress: false })
      continue
    }

    if (candidate.scheduledAt === undefined) continue
    const scheduled = epochMillis(candidate.scheduledAt)

    if (scheduled > now) continue
    // A candidate behind the evaluation instant is a downtime/misfire candidate. The durable ledger, not
    // this planner, determines whether a previously emitted fire is already committed.
    const graceMilliseconds = (input.version.misfireGraceSeconds ?? 0) * 1000
    const isMissed = now - scheduled > graceMilliseconds

    if (isMissed) {
      if (input.version.misfirePolicy === 'skip') {
        decisions.push({ ...candidate, disposition: 'misfire_skipped', shouldIngress: false })
        continue
      }

      if (input.version.misfirePolicy === 'fire_once' && firedOnce) {
        decisions.push({ ...candidate, disposition: 'misfire_skipped', shouldIngress: false })
        continue
      }

      if (catchUpCount >= input.version.maxCatchUp) {
        decisions.push({ ...candidate, disposition: 'catch_up_bounded', shouldIngress: false })
        continue
      }

      catchUpCount += 1
      firedOnce = true

      if (activeBindingRuns.has(candidate.bindingId) && input.version.overlapPolicy !== 'allow') {
        decisions.push({
          ...candidate,
          disposition: input.version.overlapPolicy === 'coalesce' ? 'overlap_coalesced' : 'overlap_skipped',
          shouldIngress: false
        })
      } else {
        decisions.push({ ...candidate, disposition: 'catch_up', shouldIngress: true })
        activeBindingRuns.add(candidate.bindingId)
      }

      continue
    }

    if (activeBindingRuns.has(candidate.bindingId) && input.version.overlapPolicy !== 'allow') {
      decisions.push({
        ...candidate,
        disposition: input.version.overlapPolicy === 'coalesce' ? 'overlap_coalesced' : 'overlap_skipped',
        shouldIngress: false
      })
    } else {
      decisions.push({ ...candidate, disposition: 'on_time', shouldIngress: true })
      activeBindingRuns.add(candidate.bindingId)
    }
  }

  return decisions
}

export function scheduleTriggerIngress(input: {
  readonly version: ScheduleVersion
  readonly candidate: ScheduleCandidate
  readonly loopId: string
  readonly teamId?: string
  readonly receivedAt: string
  readonly misfireDisposition?: 'on_time' | 'catch_up' | 'coalesced'
}): TriggerIngress {
  if (input.candidate.scheduledAt === undefined) throw new Error('A DST gap cannot enter the dispatcher')

  const fireData = {
    fireKey: input.candidate.fireKey,
    scheduleId: input.version.scheduleId,
    scheduleVersion: input.version.version,
    bindingId: input.candidate.bindingId,
    scheduledAt: input.candidate.scheduledAt,
    timezone: input.candidate.timezone,
    localDate: input.candidate.localDate,
    localTime: input.candidate.localTime,
    fold: input.candidate.fold
  }

  const payloadData = input.version.input === undefined ? fireData : input.version.input
  const configuredSchema = input.version.inputSchemaRef

  const payloadSchema =
    configuredSchema === undefined
      ? {
          kind: 'typebox_ref' as const,
          name: 'ScheduleFire',
          version: '1',
          sha256: canonicalSha256({ name: 'ScheduleFire', version: '1' })
        }
      : {
          kind: configuredSchema.kind,
          name: configuredSchema.name,
          version: configuredSchema.version ?? '1',
          sha256: configuredSchema.sha256 ?? canonicalSha256(configuredSchema)
        }

  const payloadDigest = canonicalSha256(payloadData)

  return {
    event: {
      contractVersion: 'run.v1',
      id: input.candidate.fireKey,
      workspaceId: input.version.workspaceId,
      ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
      sourceKind: 'schedule',
      eventType: 'schedule.fired',
      source: {
        kind: 'schedule',
        scheduleId: input.version.scheduleId,
        scheduleVersion: input.version.version,
        bindingId: input.candidate.bindingId,
        fireIndex: input.candidate.fireKey,
        scheduledAt: input.candidate.scheduledAt,
        timezone: input.candidate.timezone,
        misfireDisposition: input.misfireDisposition ?? 'on_time'
      },
      auth: { mode: 'scheduler', scheduleId: input.version.scheduleId, scheduleVersion: input.version.version },
      subject: { kind: 'loop', id: input.loopId },
      correlation: {
        scheduleId: input.version.scheduleId,
        scheduleVersion: input.version.version,
        bindingId: input.candidate.bindingId,
        fireKey: input.candidate.fireKey
      },
      occurredAt: input.candidate.scheduledAt,
      receivedAt: input.receivedAt,
      ordering: { key: input.candidate.fireKey, guarantee: 'source', gapPolicy: 'process_arrival' },
      payload: {
        schema: payloadSchema,
        data: payloadData,
        digest: payloadDigest
      },
      deduplication: {
        scope: `${input.version.scheduleId}:${input.version.version}:${input.candidate.bindingId}`,
        keyDigest: input.candidate.fireKey,
        basis: 'schedule_fire'
      },
      createdAt: input.receivedAt
    }
  }
}

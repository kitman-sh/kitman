import {
  branchSyncWords,
  changeRequestReference,
  deliveryStateWords,
  inputSourceWords,
  missionBranchWords,
  type MissionReleaseResult,
  type MissionReleaseRun,
  type MissionRepository,
  type DeliveryTargetSetting,
  type LoopInputDefaultEntry,
  type LoopInputDefaults,
  type ReleaseTriggerUpdate,
  releasePlanDeployWords,
  releasePlanShipWords,
  releasePlanTagWords
} from '@kitman/core'
import type {
  KitmanEffectClient,
  MissionDeliveryGrant,
  MissionDeliveryGrantActList,
  MissionDeliveryGrantSet
} from '@kitman-sh/sdk/effect'
import * as Console from 'effect/Console'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import { timeOf } from './calendar-time'
import {
  activeWorkspaceId,
  type CliEffect,
  clientFor,
  givenBranch,
  inputAssignment,
  loopClientFor,
  type ParsedCommand,
  parseCommand,
  repositoryNamed,
  requiredSessionForApi,
  resolveApiUrl,
  targetBranchLine,
  teamNamed
} from './commands'
import { CliError } from './errors'
import { missionNoun } from './mission-noun'
import { printJson } from './output'

export const missionNamed = (client: KitmanEffectClient, workspaceId: string, named: string) =>
  Effect.gen(function* () {
    const ref = named.trim()

    const mission = (yield* client.listMissions(workspaceId)).items.find(
      candidate => candidate.id === ref || candidate.name.toLowerCase() === ref.toLowerCase()
    )

    if (mission === undefined) return yield* new CliError({ message: `No ${missionNoun.noun} named ${ref}` })

    return mission
  })

/** `kitman release project <project> branch [<name>|none]`: reads, sets or clears the branch its work merges into. */
export const missionTargetBranchCommand = (
  client: KitmanEffectClient,
  workspaceId: string,
  named: string,
  given: string | undefined,
  json: boolean | undefined
) =>
  Effect.gen(function* () {
    const mission = yield* missionNamed(client, workspaceId, named)
    const update = yield* givenBranch(`release ${missionNoun.command} ${mission.name}`, given)

    const setting =
      update === undefined
        ? yield* client.getMissionTargetBranch(workspaceId, mission.id)
        : yield* client.setMissionTargetBranch(workspaceId, mission.id, update)

    return yield* json === true ? printJson(setting) : Console.log(targetBranchLine(mission.name, 'mission', setting))
  })

/** Where a Project's work is in one repository, what waits there, what it released, and its Releases' Input. */
const missionRepositoryLines = (repository: MissionRepository) => {
  const delivering = repository.delivering

  const branchLine =
    delivering === undefined || repository.targetBranch === null || repository.targetBranch === repository.defaultBranch
      ? `  ${missionBranchWords(repository)}`
      : `  ${missionBranchWords(repository)} ${changeRequestReference(delivering)} ${delivering.title}${delivering.draft ? ' (draft)' : ''}, ${deliveryStateWords[delivering.state]} ${delivering.targetBranch}`

  const run = repository.latestRun

  return [
    repository.repository,
    branchLine,
    ...(repository.branchSyncs ?? []).map(sync => `  ${sync.branch} ${branchSyncWords(sync)}`),
    ...(repository.unreleased.length === 0
      ? [`  Nothing merged into ${repository.branch} waits for a Release`]
      : [
          `  Merged into ${repository.branch}, not yet released:`,
          ...repository.unreleased.map(
            task =>
              `    ${task.key}  ${task.title}  ${task.changeRequests.map(changeRequest => changeRequestReference(changeRequest)).join(', ')}`
          )
        ]),
    ...(repository.releases.length === 0
      ? ['  No Releases yet']
      : [
          '  Releases, newest first:',
          ...repository.releases.map(
            release =>
              `    ${release.tag}${release.prerelease ? '  prerelease' : ''}  published ${release.publishedAt}${release.branch === undefined ? '' : ` from ${release.branch}`}`
          ),
          ...(repository.releasesTruncated ? ['    and older Releases'] : [])
        ]),
    ...(run === undefined
      ? []
      : [
          `  Latest Release Run: ${run.runId} ${run.status}${run.outcome === undefined ? '' : `, ${run.outcome.replaceAll('_', ' ')}`}${run.published === undefined ? '' : ` (${run.published.tag})`}${latestRunNext(run)}`
        ]),
    ...(repository.releaseRefused === undefined ? [] : [`  Release: ${repository.releaseRefused}`]),
    ...repository.inputDefaults.flatMap(entry =>
      entry.defaults.length === 0
        ? [`  When Clause ${entry.when}: no Input Defaults`]
        : [
            `  Input Defaults when ${entry.when} starts it:`,
            ...entry.defaults.map(
              value => `    ${value.field} = ${JSON.stringify(value.value)}  (from ${inputSourceWords(value)})`
            )
          ]
    )
  ]
}

/** What Release now does after a Release that failed: deploy what it published, or start again. */
const latestRunNext = (run: MissionReleaseRun) =>
  !run.failed
    ? ''
    : run.published === undefined
      ? '; it published nothing, so Release now starts again'
      : `; Release now deploys ${run.published.tag} again, cutting nothing`

/** What Release now does, or would do, in each repository. */
const missionReleaseLines = (result: MissionReleaseResult) =>
  result.repositories.length === 0
    ? [`No repository the ${missionNoun.noun} works in has completed Tasks to release`]
    : result.repositories.flatMap(plan => [
        `${plan.repository}: as ${plan.kind === 'milestone' ? `Milestone ${plan.milestoneName ?? plan.milestoneId ?? ''}'s` : `the ${missionNoun.noun}'s`} close${plan.when === undefined ? '' : `, When Clause ${plan.when}`}`,
        `  Tags ${releasePlanTagWords(plan)} on ${plan.branch}${plan.base === undefined ? '' : `, which delivers into ${plan.base}`}`,
        `  ${releasePlanShipWords(plan)}`,
        ...plan.tasks.map(task => `    ${task.key}  ${task.title}`),
        `  ${releasePlanDeployWords(plan).replace(/^d/u, 'D')}`,
        ...(plan.inputSources.length === 0
          ? []
          : [
              `  Input: ${plan.inputSources.map(source => `${source.field} from ${inputSourceWords(source)}`).join('; ')}`
            ]),
        ...(plan.blocked === undefined ? [] : [`  Starts nothing: ${plan.blocked}`]),
        ...(plan.runId === undefined ? [] : [`  Started Run ${plan.runId}`])
      ])

const plannedVersionLine = (mission: { readonly plannedVersion?: string }) =>
  mission.plannedVersion === undefined ? 'Planned version: none' : `Planned version: ${mission.plannedVersion}`

const promiseLine = (mission: { readonly promise?: string }) => `Promise: ${mission.promise ?? 'none'}`

/** Its gate Task by key, title and state; its id alone when the reader cannot read it. */
const gateLine = (client: KitmanEffectClient, workspaceId: string, mission: { readonly gateTaskId?: string }) =>
  mission.gateTaskId === undefined
    ? Effect.succeed('Gate Task: none')
    : Effect.match(client.getTeamTask(workspaceId, mission.gateTaskId), {
        onFailure: () => `Gate Task: ${mission.gateTaskId}`,
        onSuccess: task => `Gate Task: ${task.key}  ${task.title} (${task.state.name})`
      })

const missionStatuses = ['planned', 'active', 'paused', 'completed', 'canceled'] as const

const givenStatus = (given: string | undefined) =>
  given === undefined
    ? Effect.undefined
    : Effect.fromNullishOr(missionStatuses.find(status => status === given)).pipe(
        Effect.mapError(
          () => new CliError({ message: `--status takes one of ${missionStatuses.join(', ')}, not ${given}` })
        )
      )

type PostedUpdate = Effect.Success<ReturnType<KitmanEffectClient['listMissionUpdates']>>['items'][number]

/** Who drafted and approved a posted Update, or who allowed the PM to post it without approval. */
export const draftedAndApproved = (
  update: Pick<PostedUpdate, 'draftedBy' | 'approvedBy' | 'autoPosted'>,
  nameOf: (userId: string) => string
) =>
  update.autoPosted !== undefined
    ? `Posted by the PM (auto-post allowed by ${nameOf(update.autoPosted.grantedBy)})`
    : `Drafted by ${update.draftedBy.kind === 'agent' ? update.draftedBy.agent : nameOf(update.draftedBy.userId)}, approved by ${update.approvedBy === undefined ? 'nobody' : nameOf(update.approvedBy)}`

/** The Workspace's people by id; any Team lists them all, as its members or not. */
const workspacePeople = (client: KitmanEffectClient, workspaceId: string) =>
  Effect.gen(function* () {
    const [team] = (yield* client.listTeams(workspaceId)).items

    if (team === undefined) return new Map<string, string>()

    const detail = yield* client.getTeam(workspaceId, team.id)

    return new Map([...detail.members, ...detail.nonMembers].map(person => [person.id, person.name]))
  })

const deliveryCeilings = ['merge', 'tag', 'deploy'] as const

const deliveryGrantBoundary =
  "Note: the grant bounds Kitman's own merge, tag and deploy steps. It does not bound external CI deploys that a merge or tag push triggers automatically."

const recentActs = 10

/** When a grant given `--expires` ends: a bare date lasts to its end in UTC. */
const grantExpiry = (given: string) => {
  const date = given.trim()
  const time = timeOf(/^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T23:59:59.999Z` : date)

  return time === undefined
    ? Effect.fail(
        new CliError({
          message: `--expires takes a date or an ISO time, such as 2027-01-31 or 2027-01-31T12:00:00Z, not ${given}`
        })
      )
    : Effect.succeed(DateTime.formatIso(DateTime.makeUnsafe(time)))
}

const givenDeliveryGrant = ({ ceiling: given, grantTargets = [], expires }: ParsedCommand['flags']) =>
  Effect.gen(function* () {
    if (given === undefined)
      return yield* new CliError({
        message: `${missionNoun.command} delivery-grant <${missionNoun.command}> set takes --ceiling merge, tag or deploy`
      })

    const ceiling = deliveryCeilings.find(known => known === given)

    if (ceiling === undefined)
      return yield* new CliError({ message: `--ceiling takes merge, tag or deploy, not ${given}` })

    if (ceiling === 'deploy' && grantTargets.length === 0)
      return yield* new CliError({ message: '--ceiling deploy takes at least one --target' })

    if (ceiling !== 'deploy' && grantTargets.length > 0)
      return yield* new CliError({ message: `--target goes only with --ceiling deploy, not ${ceiling}` })

    const grant: MissionDeliveryGrantSet = {
      ceiling,
      ...(ceiling === 'deploy' ? { deployTargets: grantTargets } : undefined),
      ...(expires === undefined ? undefined : { expiresAt: yield* grantExpiry(expires) })
    }

    return grant
  })

type DeliveryGrantRequest = Effect.Success<ReturnType<typeof deliveryGrantRequest>>

const deliveryGrantRequest = ({ args, flags }: ParsedCommand) =>
  Effect.gen(function* () {
    const [, kind = 'show', unexpected] = args
    const usage = `${missionNoun.command} delivery-grant <${missionNoun.command}>`

    if (args.length > 1 && kind !== 'set' && kind !== 'end')
      return yield* new CliError({ message: `${usage} takes set or end, not ${kind}` })

    if (unexpected !== undefined)
      return yield* new CliError({
        message: `${usage} ${kind} takes no ${unexpected}${kind === 'set' ? '; repeat --target for each Deploy Target' : ''}`
      })

    if (kind === 'set') return { kind: 'set', grant: yield* givenDeliveryGrant(flags) } as const

    if (flags.ceiling !== undefined || flags.grantTargets !== undefined || flags.expires !== undefined)
      return yield* new CliError({ message: '--ceiling, --target and --expires go only with set' })

    return { kind: kind === 'end' ? 'end' : 'show' } as const
  })

const deliveryGrantLines = (
  missionName: string,
  grant: MissionDeliveryGrant,
  nameOf: (userId: string) => string
): readonly string[] =>
  grant.active
    ? [
        `${missionName}: delivery grant up to ${grant.ceiling}`,
        ...(grant.deployTargets.length === 0 ? [] : [`Deploy Targets: ${grant.deployTargets.join(', ')}`]),
        `Given by: ${nameOf(grant.grantedBy)}, ${grant.grantedAt}`,
        ...(grant.expiresAt === undefined ? [] : [`Ends: ${grant.expiresAt}`])
      ]
    : [`${missionName}: delivery grant off`]

type DeliveryGrantAct = MissionDeliveryGrantActList['items'][number]

/** Each act's ChangeRequest as its forge writes it, such as !42; its id when the reader cannot read it. */
const actChangeRequests = (client: KitmanEffectClient, acts: readonly DeliveryGrantAct[]) =>
  Effect.map(
    Effect.forEach(
      new Set(acts.flatMap(act => (act.changeRequestId === undefined ? [] : [act.changeRequestId]))),
      id =>
        Effect.match(client.getChangeRequest(id), {
          onFailure: () => [id, id] as const,
          onSuccess: ({ provider, externalId }) =>
            [id, changeRequestReference({ provider, number: externalId })] as const
        }),
      { concurrency: 5 }
    ),
    references => new Map<string, string>(references)
  )

const actLine = (act: DeliveryGrantAct, changeRequests: ReadonlyMap<string, string>) => {
  const changeRequest = act.changeRequestId === undefined ? undefined : changeRequests.get(act.changeRequestId)
  const target = act.deployTarget === undefined ? undefined : `to ${act.deployTarget}`
  const subject = [act.act, changeRequest, act.tag, target].filter(word => word !== undefined).join(' ')

  return `  ${act.actedAt}  ${subject}  ${act.outcome.replaceAll('_', ' ')}${act.detail === undefined ? '' : `: ${act.detail}`}`
}

/** `kitman mission delivery-grant <mission> [set|end]`: reads, gives or ends how far its PM may deliver without asking. */
const deliveryGrantCommand = (
  client: KitmanEffectClient,
  workspaceId: string,
  mission: { readonly id: string; readonly name: string },
  request: DeliveryGrantRequest,
  json: boolean | undefined
) =>
  Effect.gen(function* () {
    if (request.kind === 'end') {
      const ended = yield* client.revokeMissionDeliveryGrant(workspaceId, mission.id)

      return yield* json === true ? printJson(ended) : Console.log(`${mission.name}: its delivery grant has ended`)
    }

    if (request.kind === 'set') {
      const saved = yield* client.setMissionDeliveryGrant(workspaceId, mission.id, request.grant)

      if (json === true) {
        yield* printJson(saved)

        return yield* Console.error(deliveryGrantBoundary)
      }

      const people = yield* workspacePeople(client, workspaceId)

      return yield* Console.log(
        [...deliveryGrantLines(mission.name, saved, id => people.get(id) ?? id), '', deliveryGrantBoundary].join('\n')
      )
    }

    const [grant, acts] = yield* Effect.all(
      [
        client.getMissionDeliveryGrant(workspaceId, mission.id),
        client.listMissionDeliveryGrantActs(workspaceId, mission.id, { limit: recentActs })
      ],
      { concurrency: 2 }
    )

    if (json === true) return yield* printJson({ grant, acts })

    const people = yield* workspacePeople(client, workspaceId)
    const changeRequests = yield* actChangeRequests(client, acts.items)

    return yield* Console.log(
      [
        ...deliveryGrantLines(mission.name, grant, id => people.get(id) ?? id),
        '',
        ...(acts.items.length === 0
          ? ['No acts recorded']
          : ['Recent acts, newest first:', ...acts.items.map(act => actLine(act, changeRequests))]),
        ...(acts.nextCursor === undefined ? [] : ['  and older acts'])
      ].join('\n')
    )
  })

export function missionCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)

    if (!['show', 'release', 'update', 'updates', 'delivery-grant'].includes(command.action))
      return yield* new CliError({ message: `Unknown ${missionNoun.command} command: ${command.action}` })

    const [named] = command.args

    if (named === undefined)
      return yield* new CliError({
        message: `${missionNoun.command} ${command.action} takes a ${missionNoun.noun}, by name or id`
      })

    const grantRequest = command.action === 'delivery-grant' ? yield* deliveryGrantRequest(command) : undefined
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const client = yield* clientFor(apiUrl, yield* requiredSessionForApi(apiUrl))
    const workspaceId = yield* activeWorkspaceId(command.flags)
    const mission = yield* missionNamed(client, workspaceId, named)

    if (grantRequest !== undefined)
      return yield* deliveryGrantCommand(client, workspaceId, mission, grantRequest, command.flags.json)

    if (command.action === 'update') {
      const { plannedVersion, promise, gate } = command.flags
      const status = yield* givenStatus(command.flags.missionStatus)

      if (plannedVersion === undefined && promise === undefined && gate === undefined && status === undefined)
        return yield* new CliError({
          message: `${missionNoun.command} update takes --planned-version, --promise, --gate or --status`
        })

      const gateTaskId =
        gate === undefined
          ? undefined
          : gate === 'none'
            ? null
            : (yield* client.getTeamTask(workspaceId, gate.trim())).id

      const updated = yield* client.updateMission(workspaceId, mission.id, {
        ...(plannedVersion === undefined
          ? undefined
          : { plannedVersion: plannedVersion === 'none' ? null : plannedVersion }),
        ...(promise === undefined ? undefined : { promise: promise === 'none' ? null : promise }),
        ...(gateTaskId === undefined ? undefined : { gateTaskId }),
        ...(status === undefined ? undefined : { status })
      })

      if (command.flags.json) return yield* printJson(updated)

      return yield* Console.log(
        [
          ...(plannedVersion === undefined ? [] : [plannedVersionLine(updated)]),
          ...(promise === undefined ? [] : [promiseLine(updated)]),
          ...(gate === undefined ? [] : [yield* gateLine(client, workspaceId, updated)]),
          ...(status === undefined ? [] : [`Status: ${updated.status}`])
        ].join('\n')
      )
    }

    const autoPostMode = command.args[1]

    if (command.action === 'updates' && autoPostMode !== undefined) {
      if (autoPostMode !== 'auto' && autoPostMode !== 'approve')
        return yield* new CliError({
          message: `${missionNoun.command} updates <${missionNoun.command}> takes auto or approve, not ${autoPostMode}`
        })

      const autoPost = yield* client.setMissionAutoPost(workspaceId, mission.id, { on: autoPostMode === 'auto' })

      if (command.flags.json) return yield* printJson(autoPost)

      if (!autoPost.on) return yield* Console.log(`${mission.name}: the PM's Updates wait for approval`)

      const people = yield* workspacePeople(client, workspaceId)
      const grantor = autoPost.grantedBy === undefined ? 'you' : (people.get(autoPost.grantedBy) ?? autoPost.grantedBy)

      return yield* Console.log(`${mission.name}: the PM posts its Updates without approval (allowed by ${grantor})`)
    }

    if (command.action === 'updates') {
      const updates = yield* client.listMissionUpdates(workspaceId, mission.id)

      if (command.flags.json) return yield* printJson(updates)

      if (updates.items.length === 0) return yield* Console.log(`${mission.name} has no Update yet`)

      const people = yield* workspacePeople(client, workspaceId)
      const nameOf = (userId: string) => people.get(userId) ?? userId

      return yield* Console.log(
        updates.items
          .map(update =>
            [`${update.postedAt} ${update.health}`, draftedAndApproved(update, nameOf), update.note].join('\n')
          )
          .join('\n\n')
      )
    }

    if (command.action === 'show') {
      const detail = yield* client.getMission(workspaceId, mission.id)

      if (command.flags.json) return yield* printJson(detail)

      return yield* Console.log(
        [
          detail.name,
          promiseLine(detail),
          yield* gateLine(client, workspaceId, detail),
          plannedVersionLine(detail),
          ...(detail.repositories.length === 0
            ? ['No repository has work of it yet']
            : detail.repositories.flatMap(repository => ['', ...missionRepositoryLines(repository)]))
        ].join('\n')
      )
    }

    const milestoneRef = command.flags.milestone?.trim().toLowerCase()

    const milestone =
      milestoneRef === undefined
        ? undefined
        : mission.milestones.find(
            candidate => candidate.id.toLowerCase() === milestoneRef || candidate.name.toLowerCase() === milestoneRef
          )

    if (milestoneRef !== undefined && milestone === undefined)
      return yield* new CliError({ message: `${mission.name} has no Milestone named ${command.flags.milestone}` })

    const repository =
      command.flags.repository === undefined
        ? undefined
        : yield* repositoryNamed(client, workspaceId, command.flags.repository)

    const request = {
      ...(milestone === undefined ? undefined : { milestoneId: milestone.id }),
      ...(repository === undefined ? undefined : { repoBindingId: repository.id }),
      ...(command.flags.when === undefined ? undefined : { when: command.flags.when })
    }

    const preview = yield* client.releaseMission(workspaceId, mission.id, { ...request, preview: true })

    if (command.flags.yes !== true) {
      if (command.flags.json) return yield* printJson(preview)

      return yield* Console.log(
        [
          ...missionReleaseLines(preview),
          ...(preview.repositories.some(plan => plan.blocked === undefined)
            ? ['', 'Nothing started; give --yes to start it']
            : [])
        ].join('\n')
      )
    }

    if (!command.flags.json) yield* Console.log(missionReleaseLines(preview).join('\n'))

    const started = yield* client.releaseMission(workspaceId, mission.id, { ...request, confirm: preview.plan })

    if (command.flags.json) return yield* printJson({ preview, started })

    const runs = started.repositories.flatMap(plan =>
      plan.runId === undefined ? [] : [`${plan.repository}: Run ${plan.runId}`]
    )

    const refused = started.repositories.flatMap(plan =>
      plan.blocked === undefined ? [] : [`${plan.repository}: ${plan.blocked}`]
    )

    return yield* Console.log(
      ['', runs.length === 0 ? 'Started no Release' : `Started ${runs.join(', ')}`, ...refused].join('\n')
    )
  })
}

/** Reads or sets when Release runs for a Mission. */
export const missionReleaseTrigger = (
  client: KitmanEffectClient,
  workspaceId: string,
  named: string,
  update: ReleaseTriggerUpdate | undefined
) =>
  Effect.gen(function* () {
    const mission = yield* missionNamed(client, workspaceId, named)

    const setting =
      update === undefined
        ? yield* client.getMissionReleaseTrigger(workspaceId, mission.id)
        : yield* client.setMissionReleaseTrigger(workspaceId, mission.id, update)

    return { subject: mission.name, setting }
  })

/** Reads or sets where a Mission's delivery lands. */
export const missionDeliveryTarget = (
  client: KitmanEffectClient,
  workspaceId: string,
  named: string,
  update: { readonly target: DeliveryTargetSetting['target'] } | undefined
) =>
  Effect.gen(function* () {
    const mission = yield* missionNamed(client, workspaceId, named)

    const setting =
      update === undefined
        ? yield* client.getMissionDeliveryTarget(workspaceId, mission.id)
        : yield* client.setMissionDeliveryTarget(workspaceId, mission.id, update)

    return { subject: mission.name, setting }
  })

const inputDefaultEntryLines = (layer: LoopInputDefaults['layer']) => (entry: LoopInputDefaultEntry) => {
  const own = Object.entries(entry.values).map(([field, value]) => {
    const problem = entry.problems.find(candidate => candidate.field === field)

    return `    ${field} = ${JSON.stringify(value)}  (set here)${problem === undefined ? '' : `  invalid: ${problem.problem}`}`
  })

  const inherited = entry.inherited
    .filter(value => entry.values[value.field] === undefined)
    .map(
      value =>
        `    ${value.field} = ${JSON.stringify(value.value)}  (from ${value.layer === layer ? "this layer's default for every Run" : inputSourceWords(value)})`
    )

  const other = entry.problems
    .filter(problem => problem.field === '' || entry.values[problem.field] === undefined)
    .map(problem => `    invalid: ${problem.problem}`)

  return [
    `  ${entry.when === undefined ? 'every Run' : `When Clause ${entry.when}`}${entry.starts === undefined ? (entry.off ? ': off here' : '') : entry.starts.on ? ': starts Runs here' : `: starts no Runs here, ${entry.starts.why ?? 'it is off'}`}`,
    ...(own.length + inherited.length + other.length === 0 ? ['    nothing set or inherited'] : []),
    ...own,
    ...inherited,
    ...other
  ]
}

const inputDefaultsLines = (subject: string, settings: LoopInputDefaults, when: string | undefined) => {
  if (!settings.resolved) return [`${settings.loop} resolves to nothing for ${subject}`]

  const shown = settings.defaults.filter(entry =>
    when === undefined
      ? entry.when === undefined ||
        entry.off ||
        entry.starts?.on === false ||
        Object.keys(entry.values).length > 0 ||
        entry.problems.length > 0
      : entry.when === when
  )

  return [
    `Input Defaults of ${settings.loop} for ${subject}:`,
    ...shown.flatMap(inputDefaultEntryLines(settings.layer))
  ]
}

/**
 * `kitman loop input <loop> [--team <team>|--mission <mission>] [--when <name>] [<field>=<value>…] [--off|--on]
 * [--clear]`: reads, changes or clears a layer's Input Default for the Loop or one of its When Clauses.
 */
export function loopInputCommand(command: ParsedCommand): CliEffect {
  return Effect.gen(function* () {
    const client = yield* loopClientFor(yield* resolveApiUrl(command.flags.apiUrl))
    const workspaceId = yield* activeWorkspaceId(command.flags)
    const [loop, ...assignments] = command.args

    if (loop === undefined)
      return yield* new CliError({
        message: `Use kitman loop input <loop> [--team <team>|${missionNoun.flag} <${missionNoun.command}>] [--when <name>] [<field>=<value>...] [--off|--on] [--clear]`
      })

    if (command.flags.team !== undefined && command.flags.project !== undefined)
      return yield* new CliError({ message: `loop input takes --team or ${missionNoun.flag}, not both` })

    const parsed = assignments.map(assignment => ({ assignment, parsed: inputAssignment(assignment) }))
    const malformed = parsed.find(entry => entry.parsed === undefined)

    if (malformed !== undefined)
      return yield* new CliError({ message: `${malformed.assignment} is not <field>=<value>, such as rounds=5` })

    const changes = parsed.flatMap(entry => (entry.parsed === undefined ? [] : [entry.parsed]))

    if (command.flags.clear === true && (changes.length > 0 || command.flags.whenOff !== undefined))
      return yield* new CliError({ message: '--clear takes no <field>=<value> and no --off or --on' })

    if (command.flags.whenOff !== undefined && command.flags.when === undefined)
      return yield* new CliError({ message: '--off and --on need --when <name>: only a When Clause turns off' })

    const team =
      command.flags.team === undefined ? undefined : yield* teamNamed(client, workspaceId, command.flags.team)

    const mission =
      command.flags.project === undefined ? undefined : yield* missionNamed(client, workspaceId, command.flags.project)

    const scope = {
      ...(team === undefined ? undefined : { teamId: team.id }),
      ...(mission === undefined ? undefined : { missionId: mission.id })
    }

    const subject =
      team !== undefined
        ? `Team ${team.key}`
        : mission !== undefined
          ? `${missionNoun.noun} ${mission.name}`
          : 'the Workspace'

    const when = command.flags.when === undefined ? undefined : { when: command.flags.when }

    const settings =
      command.flags.clear === true
        ? yield* client.clearLoopInputDefaults(workspaceId, loop, { ...scope, ...when })
        : changes.length > 0 || command.flags.whenOff !== undefined
          ? yield* client.setLoopInputDefaults(workspaceId, loop, {
              ...scope,
              ...when,
              values: Object.fromEntries(
                changes.flatMap(change => ('value' in change ? [[change.field, change.value]] : []))
              ),
              unset: changes.flatMap(change => ('unset' in change ? [change.field] : [])),
              ...(command.flags.whenOff === undefined ? undefined : { off: command.flags.whenOff })
            })
          : yield* client.getLoopInputDefaults(workspaceId, loop, scope)

    if (command.flags.json) return yield* printJson(settings)

    return yield* Effect.forEach(inputDefaultsLines(subject, settings, command.flags.when), line => Console.log(line), {
      discard: true
    })
  })
}

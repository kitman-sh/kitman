import * as BunServices from '@effect/platform-bun/BunServices'
import {
  KitmanDb,
  KitmanDbLive,
  KitStore,
  KitStoreLive,
  programLoopDetail,
  programLoops,
  resolveProgramAgent
} from '@kitman/application'
import { createId, defaultKitName } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { organizations, teams } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { buildKit, type KitBuild } from '@kitman-sh/sdk/build'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Path from 'effect/Path'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { seedIntent } from '@kitman/oversight/domain'
import kit from '../kitman.config'
import { loops as kitLoops } from './index'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `software-engineering-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const efforts = new Map([
  ['implementer', 'medium'],
  ['investigator', 'high'],
  ['planner', 'high'],
  ['releaser', 'medium'],
  ['researcher', 'high'],
  ['reviewer', 'medium'],
  ['writer', 'medium'],
  ['pm', 'high'],
  // These extend another of the Kit's Agents and take its effort.
  ['planned-implementer', 'low'],
  ['code-reviewer', 'medium'],
  ['quality-reviewer', 'medium'],
  ['plan-reviewer', 'medium'],
  ['climber', 'high'],
  ['surveyor', 'high']
])

const agentIds = [...efforts.keys()]

let built: KitBuild

beforeAll(
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const path = yield* Path.Path

        return yield* buildKit(path.resolve(import.meta.dirname, '..'))
      }).pipe(Effect.provide(BunServices.layer))
    ).then(result => void (built = result)),
  300_000
)

contract('the Kit deployed on a Workspace against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const runtime = ManagedRuntime.make(Layer.provideMerge(KitStoreLive, KitmanDbLive.pipe(Layer.provide(client))))
  const run = <A, E>(effect: Effect.Effect<A, E, KitStore | KitmanDb>) => runtime.runPromise(effect)
  beforeAll(
    () =>
      run(
        Effect.gen(function* () {
          yield* KitmanDb.use(db =>
            db.insert(organizations).values({
              id: workspaceId,
              name: workspaceId,
              slug: workspaceId,
              createdAt: toDate(wallClockMillis())
            })
          )

          yield* KitmanDb.use(db =>
            db.insert(teams).values({
              id: teamId,
              organizationId: workspaceId,
              name: teamId,
              createdAt: toDate(wallClockMillis()),
              updatedAt: toDate(wallClockMillis())
            })
          )

          const store = yield* KitStore

          for (const { digest, archive } of built.setupArchives) yield* store.uploadBundle({ digest, bundle: archive })

          yield* store.uploadBundle({ digest: built.digest, bundle: built.bundle })
          yield* store.deploy({
            workspaceId,
            name: built.name,
            digest: built.digest,
            declarations: built.declarations,
            protocolVersion: built.protocolVersion,
            provenance: { clean: true },
            expectedVersion: null,
            actor: { actorType: 'human', actorId: 'owner', userId: 'owner', workspaceRole: 'owner' }
          })
        })
      ),
    300_000
  )

  // Deleting the Workspace cascades through the deployed Kit and its bundles, which takes longer than 5 s under load.
  afterAll(
    () =>
      run(KitmanDb.use(db => db.delete(organizations).where(inArray(organizations.id, [workspaceId])))).then(() =>
        runtime.dispose()
      ),
    60_000
  )

  it('resolves every Loop and Agent of the Kit', async () => {
    const loops = await run(KitmanDb.use(db => programLoops(db, { workspaceId })))

    expect(Object.keys(kitLoops).map(loopId => loops.find(loop => loop.id === loopId))).toEqual(
      Object.keys(kitLoops).map(loopId =>
        expect.objectContaining({ id: loopId, layer: 'workspace', kit: defaultKitName, digest: built.digest })
      )
    )

    const agents = await Promise.all(
      agentIds.map(agent => run(KitmanDb.use(db => resolveProgramAgent(db, { workspaceId, agent }))))
    )

    expect(agents.map(resolved => resolved?.agent.harness)).toEqual(agentIds.map(() => undefined))
    expect(agents).toEqual(
      agentIds.map(agentId => ({
        layer: 'workspace',
        agent: expect.objectContaining({ id: agentId, effort: efforts.get(agentId), role: expect.any(String) }),
        fieldLayers: expect.objectContaining({ effort: 'workspace' })
      }))
    )
  })

  it('resolves shipped Agents with semantic roles and inherent domains and routes them dynamically', async () => {
    const resolvedAgent = async (agent: string) =>
      (await run(KitmanDb.use(db => resolveProgramAgent(db, { workspaceId, agent }))))?.agent

    const implementer = await resolvedAgent('implementer')
    const planner = await resolvedAgent('planner')
    const releaser = await resolvedAgent('releaser')
    const climber = await resolvedAgent('climber')

    expect(implementer).toMatchObject({ role: 'implementer', effort: 'medium' })
    expect(implementer?.harness).toBeUndefined()
    expect(planner).toMatchObject({ role: 'planner', effort: 'high' })
    expect(planner?.harness).toBeUndefined()
    expect(releaser).toMatchObject({ role: 'releaser', domain: 'devops', effort: 'medium' })
    expect(climber).toMatchObject({ role: 'implementer', domain: 'performance', effort: 'high' })

    expect(await resolvedAgent('pm')).toMatchObject({ role: 'pm', effort: 'high' })

    for (const [reviewer, role] of [
      ['reviewer', 'reviewer'],
      ['code-reviewer', 'reviewer'],
      ['quality-reviewer', 'reviewer'],
      ['plan-reviewer', 'plan-reviewer']
    ] as const) {
      const resolved = await resolvedAgent(reviewer)

      expect(resolved).toMatchObject({ role, effort: 'medium' })
      expect(resolved?.harness).toBeUndefined()
      expect(resolved?.fallbacks).toBeUndefined()
    }
  })

  it('resolves the implement Step of a plan-reviewed Task and its other Steps at medium effort, until a Team replaces the Agent', async () => {
    const build = await run(KitmanDb.use(db => programLoopDetail(db, { workspaceId, loop: 'build' })))
    const agents: Readonly<Record<string, string>> = build?.agents ?? {}

    const resolved = async (role: 'implementer' | 'planned-implementer', teamId?: string) =>
      (
        await run(
          KitmanDb.use(db =>
            resolveProgramAgent(db, {
              workspaceId,
              agent: agents[role] ?? '',
              ...(teamId === undefined ? undefined : { teamId })
            })
          )
        )
      )?.agent

    expect(await resolved('planned-implementer')).toMatchObject({ role: 'implementer', effort: 'low' })
    expect(await resolved('implementer')).toMatchObject({ role: 'implementer', effort: 'medium' })

    await run(
      Effect.flatMap(KitStore, store =>
        store.deploy({
          workspaceId,
          teamId,
          name: `${id}-team-kit`,
          digest: built.digest,
          declarations: {
            loops: [],
            agents: { 'planned-implementer': { extends: 'planned-implementer', effort: 'high' } }
          },
          protocolVersion: built.protocolVersion,
          provenance: { clean: true },
          expectedVersion: null,
          actor: { actorType: 'human', actorId: 'owner', userId: 'owner', workspaceRole: 'owner' }
        })
      )
    )

    expect(await resolved('planned-implementer', teamId)).toMatchObject({ role: 'implementer', effort: 'high' })
    expect(await resolved('planned-implementer')).toMatchObject({ role: 'implementer', effort: 'low' })
  })

  it('serves a Loop with its Agents by role and what starts it', async () => {
    const detail = (loop: string) => run(KitmanDb.use(db => programLoopDetail(db, { workspaceId, loop })))

    expect(await detail('review')).toMatchObject({
      id: 'review',
      layer: 'workspace',
      agents: { 'code-review': 'code-reviewer', quality: 'quality-reviewer' },
      when: []
    })
    expect(await detail('firewatch')).toMatchObject({
      id: 'firewatch',
      agents: { investigator: 'investigator' },
      when: [{ event: 'monitoring.alert', input: { alert: 'alert' } }]
    })
    expect((await detail('hindsight'))?.schedule).toEqual({
      rule: { frequency: 'weekly', daysOfWeek: [1], hour: 9, minute: 0 },
      timezone: 'UTC',
      on: false,
      optIns: []
    })
    expect(await detail('mission-update')).toMatchObject({
      id: 'mission-update',
      layer: 'workspace',
      agents: { writer: 'writer' },
      when: []
    })
    expect((await detail('review'))?.schedule).toBeUndefined()
    expect(await detail(`${id}-undeclared`)).toBeUndefined()
  })

  it('carries its own setup archive', () => {
    expect(built.declarations.carried).toEqual(
      built.setupArchives.map(({ digest }) =>
        expect.objectContaining({ name: defaultKitName, version: '0.0.0-dev', setup: digest })
      )
    )
    expect(built.setupArchives).toHaveLength(1)
  })
})

/** What each Loop but Build and Hillclimb is held to, word for word as KIT-603 gives it. */
const declaredIntents = {
  'allow-host': {
    goal: "Propose the host it was given as a change to the repository's `network`, or say why it did not.",
    doneWhen: [
      "The Output's `status` is one of `opened` and `refused`, and its `reason` says why the Run ended there.",
      'When `status` is `opened`, the Output has `changeRequest`.'
    ]
  },
  backport: {
    goal: "Apply the merged ChangeRequest's change to the branch it was asked for and land it there, or say why it did not.",
    doneWhen: [
      "The Output's `status` is one of `not_merged`, `reverted`, `nothing_to_do`, `conflict` and `opened`, and its `reason` says why the Run ended there.",
      'When `status` is `opened`, the Output has `changeRequest` and `landed`.'
    ]
  },
  'compare-setups': {
    goal: 'Build past Tasks in today’s setup and in Environments, and report which finished.',
    doneWhen: [
      "The Output's `status` is one of `completed`, `paused`, `waiting`, `declined` and `insufficient_tasks`.",
      "The Output's `verdict` says pass, fail or pending, and `pairs`, `totals` and `cleanup` record the results."
    ]
  },
  dedupe: {
    goal: 'Suggest duplicate or related Tasks for a Task entering Triage without modifying any Task, relation, or state.',
    doneWhen: [
      "The Output's `status` is one of `suggested`, `no_candidates` and `no_team`.",
      'When `status` is not `suggested`, `suggestions` is empty.'
    ]
  },
  deploy: {
    goal: 'Deploy the released tag it was given to its Deploy Target, or say why the target does not run it.',
    doneWhen: [
      "The Output's `status` is one of `deployed`, `published`, `rolled_back`, `deploy_failed`, `rollback_failed`, `export_failed`, `timed_out` and `not_deployed`, and its `reason` says what happened.",
      "The Output's `tag` and `target` name the tag and the Deploy Target."
    ]
  },
  errand: {
    goal: 'Do the small change it was asked for and report how it ended.',
    doneWhen: [
      "The Output's `status` is one of `done`, `blocked`, `too_big`, `opened`, `handed_to_build` and `discarded`, and its `summary` says what the Errand did.",
      'When `status` is `opened`, the Output has `changeRequest`.'
    ]
  },
  'file-tasks': {
    goal: "File the tickets it was given as Tasks with their blockers, or return the plan reviewer's concerns and file none.",
    doneWhen: ["The Output's `concerns` is empty, or its `tasks` is empty."]
  },
  firewatch: {
    goal: "Investigate the alert it was started for and write its cited cause on the alert's Bug Task, unless the alert repeats earlier work or resolved first.",
    doneWhen: ["The Output's `status` is one of `folded`, `resolved` and `concluded`."]
  },
  hindsight: {
    goal: "Read the last week's settled Runs and propose Memory and Tasks for what kept going wrong.",
    doneWhen: [
      "The Output's `summary` says what the Run found, and `proposals` lists what it proposed, which may be nothing.",
      'Every entry of `leftOut` and `notStarted` has a reason.'
    ]
  },
  land: {
    goal: 'Deliver one branch into another through a ChangeRequest, or say why nothing merged.',
    doneWhen: [
      "The Output's `status` is one of `landed`, `ready`, `nothing`, `elsewhere`, `busy`, `needs_you` and `moved`, and its `reason` says why the Run ended there."
    ]
  },
  'settle-branch': {
    goal: 'Settle the conflicts between a branch and the branch it is made from, and land the checked result, or say why it did not.',
    doneWhen: [
      "The Output's `status` is one of `landed`, `approved`, `nothing`, `conflict` and `needs_you`, and its `reason` says why the Run ended there."
    ]
  },
  'sync-branch': {
    goal: 'Bring the branch up to date with the branch it is made from, or leave a person what could not be settled.',
    doneWhen: ["The Output's `status` is one of `synced` and `left`, and its `reason` says why the Run ended there."]
  },
  'land-epic': {
    goal: "Keep the epic's branch up to date and merge it to the default branch once every sub-task is done.",
    doneWhen: [
      "The Output's `status` is one of `not_epic`, `synced`, `landed`, `conflict` and `opened`, and its `reason` says why the Run ended there."
    ]
  },
  plan: {
    goal: 'Plan the goal it was given into reviewed tickets, then build them, file them as Tasks or leave them, as the person chose.',
    doneWhen: [
      "The Output's `title`, `outOfScope` and `afterMerge` give the plan it made.",
      'When `implemented` is true, each entry of `tickets` says whether that ticket merged, failed or was skipped. When `implemented` is false, `tasks` lists the Tasks the plan was filed as when it was filed, and is absent otherwise.',
      'When `stopped` is present, it says why the Run stopped.',
      'In mode file, `tasks` lists every Task filed into the Mission; a NeedsDecision or ReviewNotConverging fails the Run with nothing filed.'
    ]
  },
  'mission-update': {
    goal: "Draft the Mission's next Update from its recent Runs and Task changes, for a person to post; draft nothing when nothing happened.",
    doneWhen: ['The Output has `draftId` and `health`, or neither because nothing happened since the last Update.']
  },
  pm: {
    goal: 'Drive each active Mission of its Vision, or its standalone Mission, as exactly one Child Run.',
    doneWhen: ["The Output's `status` is one of `completed` and `canceled`, and its `reason` says why the PM ended."]
  },
  'talk-to-pm': {
    goal: "Talk with a person about a Vision or Mission as its PM, writing only what that subject's grants allow.",
    doneWhen: ["The Output's `status` is `talked` with a `summary` of what was decided, or `ended`."]
  },
  'pm-mission': {
    goal: "Follow one Mission's Events for its PM until it completes.",
    doneWhen: ["The Output's `status` is `completed`, and its `reason` says it handled its Mission's completion."]
  },
  release: {
    goal: "Release the merged work it was started for: cut the next version, publish it, and deploy it where the repository's Deploy Targets say, or say why it stopped.",
    doneWhen: [
      "The Output's `status` is one of `drafted`, `gate_failed`, `services_not_started`, `deploy_not_ready`, `not_mergeable`, `rejected`, `deployed`, `published`, `already_released`, `rolled_back`, `deploy_failed`, `rollback_failed`, `export_failed`, `timed_out`, `not_deployed`, `not_due`, `nothing_to_release` and `version_taken`, and its `reason` says why the Run ended there.",
      "When `status` is `deployed`, `published` or `already_released`, the Output's `tag` names the version. When `status` is `drafted`, the Output has `drafted`."
    ]
  },
  'release-set': {
    goal: "Release the Milestone's or Mission's repositories together, tagging none until every gate passes.",
    doneWhen: [
      "The Output's `status` is one of `released`, `gate_failed`, `not_drafted`, `rejected`, `not_released` and `partly_released`, and its `reason` says which repositories tagged and deployed, or why none did.",
      "Each entry of `repositories` gives that repository's Release status and reason, whether it tagged and whether it deployed."
    ]
  },
  research: {
    goal: 'Answer the question it was given from primary sources, in a reviewed report.',
    doneWhen: [
      "The Output's `reportArtifactId` names the report.",
      "The Output's `gaps` and `unreached` list what the reviewer still found missing and the sources it could not reach; each is empty when there is none."
    ]
  },
  revert: {
    goal: "Take the merged ChangeRequest's change back out of its branch and land the revert, or say why it did not.",
    doneWhen: [
      "The Output's `status` is one of `reverted`, `opened`, `already`, `not_merged`, `conflict` and `stopped`, and its `reason` says why the Run ended there."
    ]
  },
  review: {
    goal: 'Review the ChangeRequest or revision range it was given and return the findings.',
    doneWhen: [
      "The Output's `summary` and `findings` give the review, and `blocking` says whether anything blocks the change."
    ]
  },
  conductor: {
    goal: 'See its ChangeRequest through to merge, or stop and say what a person must do.',
    doneWhen: [
      "The Output's `status` is one of `merged`, `ready`, `needs_you` and `handed_back`, and its `reason` says why it stopped there."
    ]
  },
  sweep: {
    goal: "Land the dependency bot's safe updates together in one verified ChangeRequest and explain each update it left out.",
    doneWhen: [
      "The Output's `status` is one of `nothing_to_sweep`, `reported`, `opened` and `landed`, and its `summary` says what the sweep did.",
      'Every update in `left` has a reason.'
    ]
  },
  tidy: {
    goal: 'Find the code-quality improvement worth most and open it as one reviewable ChangeRequest, or say nothing is worth it.',
    doneWhen: [
      "The Output's `status` is one of `nothing_worth_it`, `reported`, `planned` and `opened`, and its `summary` says what Tidy found and did."
    ]
  }
} satisfies Readonly<Record<string, { readonly goal: string; readonly doneWhen: readonly string[] }>>

const declaredLists = new Map(Object.entries(declaredIntents).map(([loop, { doneWhen }]) => [loop, doneWhen]))

const Reasoned = Schema.Struct({ reason: Schema.String })

/** The fields of the Loops' Outputs that a done-when item reads, decoded from an Output its own schema decoded. */
const Ending = Schema.Struct({
  status: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  summary: Schema.optionalKey(Schema.String),
  tag: Schema.optionalKey(Schema.String),
  target: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  stopped: Schema.optionalKey(Schema.String),
  draftId: Schema.optionalKey(Schema.String),
  health: Schema.optionalKey(Schema.String),
  reportArtifactId: Schema.optionalKey(Schema.String),
  blocking: Schema.optionalKey(Schema.Boolean),
  implemented: Schema.optionalKey(Schema.Boolean),
  changeRequest: Schema.optionalKey(Schema.Struct({ url: Schema.String })),
  landed: Schema.optionalKey(Schema.Union([Schema.Struct({ status: Schema.String }), Schema.Array(Reasoned)])),
  drafted: Schema.optionalKey(Schema.Struct({ tag: Schema.String })),
  tasks: Schema.optionalKey(Schema.Array(Schema.Struct({ taskId: Schema.String }))),
  concerns: Schema.optionalKey(Schema.Array(Schema.Struct({ concern: Schema.String }))),
  proposals: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String }))),
  leftOut: Schema.optionalKey(Schema.Array(Reasoned)),
  notStarted: Schema.optionalKey(Schema.Array(Reasoned)),
  left: Schema.optionalKey(Schema.Array(Reasoned)),
  tickets: Schema.optionalKey(Schema.Array(Schema.Struct({ status: Schema.String }))),
  findings: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String }))),
  suggestions: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  gaps: Schema.optionalKey(Schema.Array(Schema.String)),
  unreached: Schema.optionalKey(Schema.Array(Schema.String)),
  outOfScope: Schema.optionalKey(Schema.Array(Schema.String)),
  afterMerge: Schema.optionalKey(Schema.Array(Schema.String)),
  verdict: Schema.optionalKey(Schema.String),
  pairs: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  totals: Schema.optionalKey(Schema.Unknown),
  cleanup: Schema.optionalKey(Schema.Unknown),
  repositories: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        status: Schema.String,
        reason: Schema.String,
        tagged: Schema.Union([Schema.Boolean, Schema.Literal('unknown')]),
        deployed: Schema.Boolean
      })
    )
  )
})

type Ending = typeof Ending.Type

/** One done-when item's condition, read from the Output alone, in the order of the Loop's list. */
type Condition = readonly [said: string, holds: (output: Ending) => boolean]

const filled = (text: string | undefined) => text !== undefined && text.trim() !== ''

const statusIn = (output: Ending) => output.status !== undefined

const endedWith = (field: 'reason' | 'summary'): Condition => [
  `\`status\` is a value of the schema and \`${field}\` says why`,
  output => statusIn(output) && filled(output[field])
]

const changeRequest = { id: 'cr-1', number: '12', url: 'https://forge.example/mr/12' }

const conducted = { status: 'merged', reason: 'Merged after review', fixRounds: 0, replies: 0 }

const fileTasksHolds: Condition = [
  '`concerns` is empty or `tasks` is empty',
  output => (output.concerns ?? []).length === 0 || (output.tasks ?? []).length === 0
]

/** Every normal ending of each Loop, and each done-when item's condition. */
/** A Loop's done-when conditions and an example Output of each of its normal endings. */
const endingsOf = <Outputs extends object>(ending: {
  readonly conditions: readonly Condition[]
  readonly outputs: Outputs
}) => ending

const endings = {
  'allow-host': endingsOf({
    conditions: [
      endedWith('reason'),
      [
        '`status` is not `opened`, or `changeRequest` is present',
        output => output.status !== 'opened' || output.changeRequest !== undefined
      ]
    ],
    outputs: {
      opened: { status: 'opened', reason: 'It proposes api.example.com for the repository.', changeRequest },
      refused: { status: 'refused', reason: 'It also changes checks.unit' }
    }
  }),
  backport: endingsOf({
    conditions: [
      endedWith('reason'),
      [
        '`status` is not `opened`, or `changeRequest` and `landed` are present',
        output => output.status !== 'opened' || (output.changeRequest !== undefined && output.landed !== undefined)
      ]
    ],
    outputs: {
      not_merged: { status: 'not_merged', reason: 'The ChangeRequest is still open' },
      reverted: { status: 'reverted', reason: 'The change was reverted' },
      nothing_to_do: { status: 'nothing_to_do', reason: 'The branch already has it' },
      conflict: { status: 'conflict', reason: 'src/a.ts conflicts' },
      opened: { status: 'opened', reason: 'Opened and merged', changeRequest, landed: conducted }
    }
  }),
  dedupe: endingsOf({
    conditions: [
      ['`status` is a value of the schema', statusIn],
      [
        '`status` is `suggested`, or `suggestions` is empty',
        output => output.status === 'suggested' || (output.suggestions ?? []).length === 0
      ]
    ],
    outputs: {
      suggested: {
        status: 'suggested',
        taskId: 'task-1',
        suggestions: [{ candidateTaskId: 'task-2', verdict: 'duplicate_of', reason: 'Same bug report', state: 'open' }]
      },
      no_candidates: { status: 'no_candidates', taskId: 'task-1', suggestions: [] },
      no_team: { status: 'no_team', taskId: 'task-1', suggestions: [] }
    }
  }),
  'compare-setups': endingsOf({
    conditions: [
      ['`status` is a value of the schema', statusIn],
      [
        '`verdict`, `pairs`, `totals` and `cleanup` are present',
        output =>
          output.verdict !== undefined &&
          output.pairs !== undefined &&
          output.totals !== undefined &&
          output.cleanup !== undefined
      ]
    ],
    outputs: {
      completed: {
        status: 'completed',
        verdict: 'pass',
        comparisonId: 'cmp-1',
        allowedGap: 1,
        selectedTasks: [],
        pairs: [],
        remainingTasks: [],
        totals: {
          current: {
            builds: 0,
            finished: 0,
            failed: 0,
            durationMs: 0,
            tokens: 0,
            networkHostRefused: [],
            networkHostsRequested: [],
            environmentsLost: 0
          },
          vm: {
            builds: 0,
            finished: 0,
            failed: 0,
            durationMs: 0,
            tokens: 0,
            networkHostRefused: [],
            networkHostsRequested: [],
            environmentsLost: 0
          }
        },
        cleanup: { branchesCreated: 0, branchesDeleted: 0, changeRequestsClosed: 0 }
      },
      paused: {
        status: 'paused',
        verdict: 'pending',
        comparisonId: 'cmp-1',
        allowedGap: 1,
        selectedTasks: [],
        pairs: [],
        remainingTasks: [],
        totals: {
          current: {
            builds: 0,
            finished: 0,
            failed: 0,
            durationMs: 0,
            tokens: 0,
            networkHostRefused: [],
            networkHostsRequested: [],
            environmentsLost: 0
          },
          vm: {
            builds: 0,
            finished: 0,
            failed: 0,
            durationMs: 0,
            tokens: 0,
            networkHostRefused: [],
            networkHostsRequested: [],
            environmentsLost: 0
          }
        },
        cleanup: { branchesCreated: 0, branchesDeleted: 0, changeRequestsClosed: 0 }
      },
      waiting: {
        status: 'waiting',
        verdict: 'pending',
        comparisonId: 'cmp-1',
        questionId: 'q-1',
        allowedGap: 0,
        selectedTasks: [],
        pairs: [],
        remainingTasks: [],
        totals: {
          current: {
            builds: 0,
            finished: 0,
            failed: 0,
            durationMs: 0,
            tokens: 0,
            networkHostRefused: [],
            networkHostsRequested: [],
            environmentsLost: 0
          },
          vm: {
            builds: 0,
            finished: 0,
            failed: 0,
            durationMs: 0,
            tokens: 0,
            networkHostRefused: [],
            networkHostsRequested: [],
            environmentsLost: 0
          }
        },
        cleanup: { branchesCreated: 0, branchesDeleted: 0, changeRequestsClosed: 0 }
      },
      declined: {
        status: 'declined',
        verdict: 'pending',
        comparisonId: 'cmp-1',
        allowedGap: 0,
        selectedTasks: [],
        pairs: [],
        remainingTasks: [],
        totals: {
          current: {
            builds: 0,
            finished: 0,
            failed: 0,
            durationMs: 0,
            tokens: 0,
            networkHostRefused: [],
            networkHostsRequested: [],
            environmentsLost: 0
          },
          vm: {
            builds: 0,
            finished: 0,
            failed: 0,
            durationMs: 0,
            tokens: 0,
            networkHostRefused: [],
            networkHostsRequested: [],
            environmentsLost: 0
          }
        },
        cleanup: { branchesCreated: 0, branchesDeleted: 0, changeRequestsClosed: 0 }
      },
      insufficient_tasks: {
        status: 'insufficient_tasks',
        verdict: 'pending',
        comparisonId: 'cmp-1',
        allowedGap: 0,
        selectedTasks: [],
        pairs: [],
        remainingTasks: [],
        totals: {
          current: {
            builds: 0,
            finished: 0,
            failed: 0,
            durationMs: 0,
            tokens: 0,
            networkHostRefused: [],
            networkHostsRequested: [],
            environmentsLost: 0
          },
          vm: {
            builds: 0,
            finished: 0,
            failed: 0,
            durationMs: 0,
            tokens: 0,
            networkHostRefused: [],
            networkHostsRequested: [],
            environmentsLost: 0
          }
        },
        cleanup: { branchesCreated: 0, branchesDeleted: 0, changeRequestsClosed: 0 }
      }
    }
  }),
  deploy: endingsOf({
    conditions: [
      endedWith('reason'),
      ['`tag` and `target` are present', output => filled(output.tag) && filled(output.target)]
    ],
    outputs: Object.fromEntries(
      [
        'deployed',
        'published',
        'rolled_back',
        'deploy_failed',
        'rollback_failed',
        'export_failed',
        'timed_out',
        'not_deployed'
      ].map(status => [status, { status, reason: `1.2.0 ${status}`, tag: '1.2.0', target: 'production' }])
    )
  }),
  errand: endingsOf({
    conditions: [
      endedWith('summary'),
      [
        '`status` is not `opened`, or `changeRequest` is present',
        output => output.status !== 'opened' || output.changeRequest !== undefined
      ]
    ],
    outputs: {
      done: { status: 'done', summary: 'Renamed the flag' },
      blocked: { status: 'blocked', summary: 'The API key is missing' },
      too_big: { status: 'too_big', summary: 'It touches every Loop' },
      opened: { status: 'opened', summary: 'Opened the rename', changeRequest },
      handed_to_build: { status: 'handed_to_build', summary: 'Handed to Build' },
      discarded: { status: 'discarded', summary: 'Discarded at the person’s word' }
    }
  }),
  'file-tasks': endingsOf({
    conditions: [fileTasksHolds],
    outputs: {
      filed: { tasks: [{ key: 'ENG-1', taskId: 'task-1' }], concerns: [] },
      concerns: { tasks: [], concerns: [{ ticket: 'login', concern: 'Its criteria overlap another ticket' }] },
      'given no tickets': { tasks: [], concerns: [] }
    }
  }),
  firewatch: endingsOf({
    conditions: [['`status` is a value of the schema', statusIn]],
    outputs: {
      folded: { status: 'folded', joinedRunId: 'run-1', resolvedDuring: false, fix: 'none' },
      resolved: { status: 'resolved', resolvedDuring: true, fix: 'unneeded' },
      concluded: {
        status: 'concluded',
        taskId: 'task-1',
        conclusionArtifactId: 'artifact-1',
        resolvedDuring: false,
        fix: 'declined'
      }
    }
  }),
  hindsight: endingsOf({
    conditions: [
      [
        '`summary` is present and `proposals` is a list',
        output => filled(output.summary) && output.proposals !== undefined
      ],
      [
        'every entry of `leftOut` and `notStarted` has a reason',
        output => [...(output.leftOut ?? []), ...(output.notStarted ?? [])].every(entry => filled(entry.reason))
      ]
    ],
    outputs: {
      proposals: {
        summary: 'Builds kept missing the lint check',
        proposals: [
          {
            key: 'lint',
            category: 'checks',
            kind: 'memory',
            id: 'memory-1',
            matched: false,
            runIds: ['run-1'],
            recurrence: 3
          }
        ],
        leftOut: [{ key: 'flaky', reason: 'Seen once' }],
        improvements: [],
        notStarted: [{ key: 'docs', reason: 'Nobody approved it' }]
      },
      none: { summary: 'Nothing kept going wrong', proposals: [], leftOut: [], improvements: [], notStarted: [] }
    }
  }),
  land: endingsOf({
    conditions: [endedWith('reason')],
    outputs: Object.fromEntries(
      ['landed', 'ready', 'nothing', 'elsewhere', 'busy', 'needs_you', 'moved'].map(status => [
        status,
        { status, reason: `main ${status}` }
      ])
    )
  }),
  'settle-branch': endingsOf({
    conditions: [endedWith('reason')],
    outputs: {
      landed: { status: 'landed', reason: 'main went into integration/inbox', base: 'main-head', changeRequest },
      approved: { status: 'approved', reason: 'The forge refused the merge', base: 'main-head', changeRequest },
      nothing: { status: 'nothing', reason: 'integration/inbox already has everything on main' },
      conflict: { status: 'conflict', reason: 'src/a.ts conflicts', files: ['src/a.ts'] },
      needs_you: { status: 'needs_you', reason: 'A check fails', changeRequest }
    }
  }),
  'sync-branch': endingsOf({
    conditions: [endedWith('reason')],
    outputs: {
      synced: { status: 'synced', reason: 'Merged main into integration/inbox', base: 'main-head' },
      left: { status: 'left', reason: 'src/a.ts conflicts', unsettled: ['src/a.ts conflicts'] }
    }
  }),
  'land-epic': endingsOf({
    conditions: [endedWith('reason')],
    outputs: {
      not_epic: { status: 'not_epic', reason: 'The Task has no epic' },
      synced: { status: 'synced', reason: 'Merged main into the epic branch' },
      landed: { status: 'landed', reason: 'The epic merged', changeRequest, landed: conducted },
      conflict: { status: 'conflict', reason: 'src/a.ts conflicts' },
      opened: { status: 'opened', reason: 'Opened the epic’s ChangeRequest', changeRequest }
    }
  }),
  plan: endingsOf({
    conditions: [
      [
        '`title` is present, and `outOfScope` and `afterMerge` are lists',
        output => filled(output.title) && output.outOfScope !== undefined && output.afterMerge !== undefined
      ],
      [
        'when `implemented` is true each entry of `tickets` is merged, failed or skipped; when false, `tasks` is a list or absent',
        output =>
          output.implemented === true
            ? (output.tickets ?? []).every(ticket => ['merged', 'failed', 'skipped'].includes(ticket.status))
            : output.tickets !== undefined
      ],
      ['`stopped` is absent or says why', output => output.stopped === undefined || filled(output.stopped)],
      ['`tasks` is absent or lists Tasks', output => (output.tasks ?? []).every(task => filled(task.taskId))]
    ],
    outputs: {
      implemented: {
        title: 'Login',
        outOfScope: [],
        afterMerge: [],
        rejected: [],
        implemented: true,
        tickets: [
          { key: 'login', title: 'Login', status: 'merged' },
          { key: 'logout', title: 'Logout', status: 'failed' },
          { key: 'reset', title: 'Reset', status: 'skipped' }
        ],
        deliveries: [changeRequest]
      },
      filed: {
        title: 'Login',
        outOfScope: ['SSO'],
        afterMerge: ['Users sign in'],
        rejected: [],
        implemented: false,
        tickets: [],
        deliveries: [],
        tasks: [{ key: 'ENG-1', taskId: 'task-1' }]
      },
      'filed in mode file': {
        title: 'Login',
        outOfScope: ['SAML'],
        afterMerge: [],
        rejected: [],
        implemented: false,
        tickets: [],
        deliveries: [],
        tasks: [
          { key: 'login', taskId: 'task-1' },
          { key: 'gate', taskId: 'task-2' }
        ]
      },
      'finished without either': {
        title: 'Login',
        outOfScope: [],
        afterMerge: [],
        rejected: [],
        implemented: false,
        tickets: [],
        deliveries: []
      },
      stopped: {
        title: 'Login',
        outOfScope: [],
        afterMerge: [],
        rejected: [],
        stopped: 'The person stopped after the review',
        implemented: false,
        tickets: [],
        deliveries: []
      }
    }
  }),
  'mission-update': endingsOf({
    conditions: [
      [
        '`draftId` and `health` are both present or both absent',
        output => (output.draftId === undefined) === (output.health === undefined)
      ]
    ],
    outputs: { drafted: { draftId: 'draft-1', health: 'on_track' }, 'nothing to draft': {} }
  }),
  pm: endingsOf({
    conditions: [endedWith('reason')],
    outputs: {
      completed: { status: 'completed', reason: 'Its Vision was completed and its Child Runs settled' },
      canceled: { status: 'canceled', reason: 'Its Vision was canceled and its Child Runs settled' }
    }
  }),
  'talk-to-pm': endingsOf({
    conditions: [['`status` `talked` has `summary`', output => output.status !== 'talked' || filled(output.summary)]],
    outputs: { talked: { status: 'talked', summary: 'Wrote a standing order' }, ended: { status: 'ended' } }
  }),
  'pm-mission': endingsOf({
    conditions: [endedWith('reason')],
    outputs: { completed: { missionId: 'mission-1', status: 'completed', reason: 'Its Mission completed' } }
  }),
  release: endingsOf({
    conditions: [
      endedWith('reason'),
      [
        '`status` `deployed` or `published` has `tag`, and `drafted` has `drafted`',
        output =>
          ((output.status !== 'deployed' && output.status !== 'published' && output.status !== 'already_released') ||
            filled(output.tag)) &&
          (output.status !== 'drafted' || output.drafted !== undefined)
      ]
    ],
    outputs: {
      ...Object.fromEntries(
        [
          'gate_failed',
          'services_not_started',
          'deploy_not_ready',
          'not_mergeable',
          'rejected',
          'deployed',
          'published',
          'already_released',
          'rolled_back',
          'deploy_failed',
          'rollback_failed',
          'export_failed',
          'timed_out',
          'not_deployed',
          'not_due',
          'nothing_to_release',
          'version_taken'
        ].map(status => [status, { status, reason: `1.2.0 ${status}`, tag: '1.2.0' }])
      ),
      drafted: {
        status: 'drafted',
        reason: 'Told to stop after its notes',
        drafted: {
          tag: '1.2.0',
          revision: 'abc123',
          previousTag: '1.1.0',
          changeRequests: [],
          unlinked: 0,
          title: '1.2.0',
          notes: 'Login'
        }
      }
    }
  }),
  'release-set': endingsOf({
    conditions: [
      endedWith('reason'),
      [
        'each entry of `repositories` has a status, a reason, whether it tagged and whether it deployed',
        output =>
          output.repositories !== undefined &&
          output.repositories.every(entry => filled(entry.status) && filled(entry.reason))
      ]
    ],
    outputs: Object.fromEntries(
      ['released', 'gate_failed', 'not_drafted', 'rejected', 'not_released', 'partly_released'].map(status => [
        status,
        {
          status,
          reason: `platform ${status}`,
          repositories: [
            { repoBindingId: 'repo-1', status: 'deployed', reason: 'Deployed', tagged: true, deployed: true }
          ]
        }
      ])
    )
  }),
  research: endingsOf({
    conditions: [
      ['`reportArtifactId` is present', output => filled(output.reportArtifactId)],
      ['`gaps` and `unreached` are lists', output => output.gaps !== undefined && output.unreached !== undefined]
    ],
    outputs: {
      gaps: { reportArtifactId: 'artifact-1', gaps: ['No benchmark'], unreached: ['https://paywalled.example'] },
      'no gaps': { reportArtifactId: 'artifact-1', gaps: [], unreached: [] }
    }
  }),
  revert: endingsOf({
    conditions: [endedWith('reason')],
    outputs: Object.fromEntries(
      ['reverted', 'opened', 'already', 'not_merged', 'conflict', 'stopped'].map(status => [
        status,
        { status, reason: `!12 ${status}` }
      ])
    )
  }),
  review: endingsOf({
    conditions: [
      [
        '`summary` is present, `findings` is a list and `blocking` is a boolean',
        output => filled(output.summary) && output.findings !== undefined && output.blocking !== undefined
      ]
    ],
    outputs: {
      blocks: {
        findings: [
          { id: 'f1', severity: 'blocker', file: 'src/a.ts', line: 3, detail: 'Drops the input', seats: ['code'] }
        ],
        blocking: true,
        summary: 'One blocker',
        followUps: [],
        verdicts: [],
        artifactId: 'artifact-1'
      },
      'does not block': {
        findings: [],
        blocking: false,
        summary: 'Nothing found',
        followUps: [],
        verdicts: [],
        artifactId: 'artifact-1'
      }
    }
  }),
  conductor: endingsOf({
    conditions: [endedWith('reason')],
    outputs: Object.fromEntries(
      ['merged', 'ready', 'needs_you', 'handed_back'].map(status => [
        status,
        { status, reason: `!12 ${status}`, fixRounds: 0, replies: 0 }
      ])
    )
  }),
  sweep: endingsOf({
    conditions: [
      endedWith('summary'),
      ['every update in `left` has a reason', output => (output.left ?? []).every(update => filled(update.reason))]
    ],
    outputs: Object.fromEntries(
      ['nothing_to_sweep', 'reported', 'opened', 'landed'].map(status => [
        status,
        {
          status,
          summary: `Sweep ${status}`,
          landed: [],
          left: [{ number: '7', title: 'Bump effect', url: 'https://forge.example/mr/7', reason: 'Major version' }]
        }
      ])
    )
  }),
  tidy: endingsOf({
    conditions: [endedWith('summary')],
    outputs: Object.fromEntries(
      ['nothing_worth_it', 'reported', 'planned', 'opened'].map(status => [
        status,
        { status, summary: `Tidy ${status}` }
      ])
    )
  })
}

const manifestOf = (loop: string) => {
  const manifest = built.declarations.loops.find(declared => declared.id === loop)

  if (manifest === undefined) throw new Error(`The built Kit has no ${loop} Loop`)

  return manifest
}

const OutputFields = Schema.Struct({
  properties: Schema.Record(Schema.String, Schema.Struct({ enum: Schema.optionalKey(Schema.Array(Schema.String)) }))
})

const outputFields = (loop: string) => Schema.decodeUnknownSync(OutputFields)(manifestOf(loop).output).properties

const statusValues = (loop: string): readonly string[] => outputFields(loop).status?.enum ?? []

const declaredOf = (loop: string) => {
  const { intent } = manifestOf(loop)

  if (intent === undefined) throw new Error(`The built ${loop} Loop declares no Intent`)

  return intent
}

const backticked = (item: string) => [...item.matchAll(/`([^`]+)`/g)].map(match => match[1] ?? '')

describe("each Loop's own Intent", () => {
  it('declares in the built manifest the goal and done-when list of each Loop, and the Task for Build and Hillclimb', () => {
    expect(manifestOf('build').intent).toBe('task')
    expect(manifestOf('hillclimb').intent).toBe('task')

    for (const [loop, intent] of Object.entries(declaredIntents)) expect(manifestOf(loop).intent).toEqual(intent)
  })

  it("declares reviewsScope for Build alone, so Hillclimb's criteria stay with the final Judgement", () => {
    expect(manifestOf('build').reviewsScope).toBe(true)

    for (const loop of built.declarations.loops.filter(declared => declared.id !== 'build'))
      expect(loop.reviewsScope, loop.id).toBeUndefined()
  })

  it('leaves no shipped Loop with the default goal', () => {
    for (const loop of built.declarations.loops) {
      expect(loop.intent, loop.id).not.toEqual({ goal: `Run the ${loop.id} Loop`, doneWhen: [] })
      expect(loop.intent === 'task' || loop.id in declaredIntents, loop.id).toBe(true)
    }
  })

  it("names in each done-when item only fields of the Loop's Output and values of its status, and every value when it names one", () => {
    for (const [loop, { doneWhen }] of Object.entries(declaredIntents)) {
      const fields = Object.keys(outputFields(loop))
      const statuses = statusValues(loop)
      const words = doneWhen.flatMap(backticked)

      expect(
        words.filter(word => !fields.includes(word) && !statuses.includes(word)),
        loop
      ).toEqual([])

      if (words.some(word => statuses.includes(word) && word !== 'status'))
        expect(
          statuses.filter(status => !words.includes(status)),
          loop
        ).toEqual([])
    }
  })

  it('names nothing but tasks and concerns in File Tasks’ item, and nothing of tickets', () => {
    const [item = ''] = declaredIntents['file-tasks']?.doneWhen ?? []

    expect(backticked(item).toSorted()).toEqual(['concerns', 'tasks'])
    expect(item).not.toMatch(/ticket/i)
  })

  it('meets every done-when item at each normal ending of each Loop, as an Output its schema decodes', () => {
    expect(Object.keys(endings).toSorted()).toEqual(Object.keys(declaredIntents).toSorted())

    for (const [loop, { conditions, outputs }] of Object.entries(endings)) {
      const definition = kit.loops.find(shipped => shipped.id === loop)

      if (definition === undefined) throw new Error(`The Kit has no ${loop} Loop`)

      expect(conditions, loop).toHaveLength(declaredLists.get(loop)?.length ?? 0)

      const statuses = statusValues(loop)

      if (statuses.length > 0) expect(Object.keys(outputs).toSorted(), loop).toEqual(statuses.toSorted())

      for (const [ending, output] of Object.entries(outputs)) {
        const read = Schema.decodeUnknownSync(Ending)(Schema.decodeSync(definition.output)(output))

        for (const [said, holds] of conditions) expect(holds(read), `${loop} ${ending}: ${said}`).toBe(true)
      }
    }
  })

  it('refuses a File Tasks Output with both a concern and a filed Task', () => {
    const [, holds] = fileTasksHolds

    expect(
      holds({
        tasks: [{ taskId: 'task-1' }],
        concerns: [{ concern: 'Its criteria overlap another ticket' }]
      })
    ).toBe(false)
  })

  it("seeds a top-level Release on a Task with Release's goal and list and nothing of the Task", () => {
    const intent = seedIntent({
      loop: 'release',
      declared: declaredOf('release'),
      task: {
        title: 'ENG-9 Ship the login page',
        description: 'Users sign in with email',
        acceptanceCriteria: ['A user signs in'],
        promise: 'Users can sign in',
        outOfScope: ['SSO']
      },
      launchConstraints: []
    })

    expect({ goal: intent.goal, doneWhen: intent.doneWhen }).toEqual(declaredIntents.release)
    expect(JSON.stringify(intent)).not.toMatch(/ENG-9|sign in|SSO/)
  })

  it('seeds a top-level Conductor started with launch words with the words as its goal and no done-when', () => {
    const intent = seedIntent({
      loop: 'conductor',
      declared: declaredOf('conductor'),
      launchWords: 'Get !12 merged today',
      launchConstraints: []
    })

    expect({ goal: intent.goal, doneWhen: intent.doneWhen }).toEqual({ goal: 'Get !12 merged today', doneWhen: [] })
  })
})

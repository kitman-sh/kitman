import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@effect/vitest'
import { createId, type CommandResult, type DeployFile } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  auditEvents,
  deployApprovals,
  members,
  organizations,
  questions,
  notifications,
  releases,
  repoBindings,
  runnerReplicas,
  runners,
  runs,
  runJournalDeferreds,
  teamDeliverySettings,
  teamMembers,
  teams,
  users,
  workUnits
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { DeployFileReader } from './deploy-file-reader'
import { deployedLoop } from './deployed-loop.test-support'
import { deployTargetsOf } from './deploy-records'
import { ApplicationError } from './errors'
import { ProgramRunStore, ProgramRunStoreLive, type ProgramLease, type VerificationClaim } from './program-run.store'
import { questionFromRow } from './run.service'
import { secretKeyringFrom } from './secret-keyring'
import { newTestKey } from './secret-keyring.fixture'
import { SecretStore, SecretStoreLive } from './secret.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `deploy-approvals-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const runnerId = `${id}-runner`

const replicaId = `${id}-replica`

const repoBindingId = `${id}-repo`

const loop = `${id}-deployer`

const person = `${id}-owner`

const member = `${id}-member`

/** Two Deploy Targets that name the Runner. */
const [fleet, canary] = ['fleet', 'canary'] as const

const commits = { 'v1.1.0': '1'.repeat(40), 'v1.2.0': '2'.repeat(40), 'v1.3.0': '3'.repeat(40) } as const

type Tag = keyof typeof commits

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const times = { createdAt: now, updatedAt: now }

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db.insert(teams).values({ id: teamId, organizationId: workspaceId, name: teamId, ...times })

  for (const [userId, role] of [
    [person, 'owner'],
    [member, 'member']
  ] as const) {
    yield* db.insert(users).values({ id: userId, name: role, email: `${userId}@example.com`, ...times })
    yield* db
      .insert(members)
      .values({ id: `${userId}-membership`, organizationId: workspaceId, userId, role, createdAt: now })
  }

  yield* db.insert(repoBindings).values({
    id: repoBindingId,
    workspaceId,
    teamId,
    provider: 'github',
    host: 'github.com',
    owner: 'acme',
    name: 'platform',
    defaultTargetBranch: 'main',
    deployTargetRunnersJson: { [fleet]: [runnerId], [canary]: [runnerId] },
    ...times
  })

  for (const [tag, revision] of Object.entries(commits))
    yield* db.insert(releases).values({
      id: `release-${createId()}`,
      workspaceId,
      teamId,
      repoBindingId,
      tag,
      version: tag.slice(1),
      prerelease: false,
      revision,
      source: 'forge',
      publishedAt: now,
      ...times
    })

  yield* db.insert(agentHosts).values({ id: `${id}-host`, ...times })
  yield* db.insert(agents).values({
    id: `${id}-agent`,
    name: 'runner',
    hostId: `${id}-host`,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId }),
    ...times
  })
  yield* db.insert(runners).values({
    id: runnerId,
    workspaceId,
    agentIdentityId: `${id}-agent`,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: 'fleet-eu',
    status: 'active',
    capabilitiesJson: {
      harnesses: [],
      configWriters: [],
      sandboxBackends: [],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: [],
      resourceLimits: {}
    },
    lastHeartbeatAt: now,
    ...times
  })
  yield* db.insert(runnerReplicas).values({
    id: replicaId,
    workspaceId,
    runnerId,
    name: replicaId,
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: {},
    lastHeartbeatAt: now,
    ...times
  })
  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(loop, 'hex'),
    loopSlug: loop,
    manifest: {
      id: loop,
      capabilities: ['run_command', 'verify'],
      checkout: 'read',
      input: {
        type: 'object',
        properties: { repoBindingId: { type: 'string' }, scriptTag: { type: 'string' } }
      }
    },
    bundle: 'deployer'
  })
})

/** The deploy files the forge gives at each commit; an Error is a forge that gives none. */
const forge = new Map<string, readonly DeployFile[] | Error>()

const script = (hash: string): DeployFile => ({ path: '.kitman/deploy', status: 'read', kind: 'file', hash })

const config: DeployFile = { path: 'kitman.config.ts', status: 'read', kind: 'file', hash: 'c'.repeat(40) }

const charts = (hash: string): DeployFile => ({ path: 'infra/charts', status: 'read', kind: 'directory', hash })

const listed = [script('d'.repeat(40)), charts('e'.repeat(40)), config]

const DeployFileReaderFake = Layer.succeed(DeployFileReader, {
  at: (_repository, { revision }) => {
    const files = forge.get(revision) ?? new Error('the forge knows no such commit')

    return files instanceof Error ? Effect.fail(files) : Effect.succeed(files)
  }
})

contract('the deploy files of a target that names Runners', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

  const infrastructure = Layer.mergeAll(
    Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client)),
    secretKeyringFrom(Redacted.make(newTestKey)),
    DeployFileReaderFake
  )

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(ProgramRunStoreLive, Layer.provideMerge(SecretStoreLive, infrastructure))
  )

  const run = <A, E>(effect: Effect.Effect<A, E, ProgramRunStore | SecretStore | KitmanDb>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const withStore = <A, E>(work: (store: ProgramRunStore['Service']) => Effect.Effect<A, E>) =>
    run(Effect.flatMap(ProgramRunStore, work))

  const withDb = <A, E>(work: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => run(Effect.flatMap(KitmanDb, work))

  const refusal = <A>(effect: Effect.Effect<A, Error, ProgramRunStore | SecretStore>) =>
    run(Effect.flip(effect)).pipe(
      Effect.map(error => ({
        code: error instanceof ApplicationError ? error.code : undefined,
        message: error.message
      }))
    )

  const secretFor = (target: string, name: string) =>
    run(
      SecretStore.use(store =>
        store.set({
          workspaceId,
          name,
          value: Redacted.make(`${name} of ${target}`),
          deployTarget: { repoBindingId, target },
          actor: { actorType: 'human', actorId: person, workspaceRole: 'owner' }
        })
      )
    )

  beforeAll(() =>
    runtime
      .runPromise(seed)
      .then(() => Effect.runPromise(Effect.andThen(secretFor(fleet, 'FLEET_KEY'), secretFor(canary, 'CANARY_KEY'))))
  )

  afterAll(() => runtime.dispose())

  beforeEach(() => {
    forge.clear()

    for (const revision of Object.values(commits)) forge.set(revision, listed)

    return Effect.runPromise(
      withDb(db =>
        Effect.gen(function* () {
          yield* db.delete(deployApprovals).where(eq(deployApprovals.workspaceId, workspaceId))
          yield* db.update(runs).set({ status: 'canceled' }).where(eq(runs.workspaceId, workspaceId))
        })
      )
    )
  })

  const admit = (requestedByUserId = person) =>
    Effect.map(
      withStore(store =>
        store.admit({
          workspaceId,
          teamId,
          loop,
          input: { repoBindingId },
          actor: { actorType: 'human', actorId: requestedByUserId },
          requestedByUserId
        })
      ),
      admitted => admitted.id
    )

  /** The Run's program under a lease of its own. */
  const programOf = (runId: string) =>
    withStore(store =>
      Effect.gen(function* () {
        for (let tries = 0; tries < 20; tries++) {
          const claimed = yield* store.claimOrchestration({
            workspaceId,
            teamIds: [teamId],
            runnerId,
            runnerReplicaId: replicaId,
            capacitySlot: 'slot-1',
            idempotencyKey: createId(),
            leaseDurationSeconds: 60
          })

          if (claimed === undefined) break
          const lease: ProgramLease = { workUnitId: claimed.id, ...claimed.lease }

          if (claimed.runId === runId) return lease
          yield* store.suspend(lease)
        }

        return yield* Effect.die(`no orchestration for ${runId}`)
      })
    )

  /** Starts the deploy of a tag in a Run of its own. */
  const deploy = (
    tag: Tag,
    target: string = fleet,
    requestedByUserId?: string,
    sets: { readonly env?: Readonly<Record<string, string>>; readonly secrets?: readonly string[] } = {}
  ) =>
    Effect.gen(function* () {
      const runId = yield* admit(requestedByUserId)
      const lease = yield* programOf(runId)

      const { verificationId } = yield* withStore(store =>
        store.startVerification(lease, {
          step: 'deploy',
          deferredName: 'command/deploy',
          command: { run: 'deploy', args: [tag, 'v1.0.0'], ...sets, env: { ...sets.env, KITMAN_DEPLOY_TARGET: target } }
        })
      )

      return { runId, verificationId, lease }
    })

  /** A Runner of the target asks for a deploy, as it does while it is idle. */
  const claimDeploy = withStore(store =>
    Effect.gen(function* () {
      yield* store.readDeployFiles({ workspaceId, runnerId })

      return yield* store.claimVerification({
        workspaceId,
        teamIds: [teamId],
        runnerId,
        runnerReplicaId: replicaId,
        capacitySlot: 'deploy-1',
        pool: 'io',
        idempotencyKey: createId(),
        deploys: true,
        runsCommands: true,
        readsProfiles: true,
        deployOnly: true
      })
    })
  )

  const settle = (
    claimed: VerificationClaim | undefined,
    outcome: Parameters<ProgramRunStore['Service']['completeVerification']>[1]
  ) =>
    claimed === undefined
      ? Effect.die('the deploy was not offered')
      : withStore(store =>
          store.completeVerification(
            {
              workUnitId: claimed.verification.id,
              leaseOwnerId: runnerId,
              runnerReplicaId: replicaId,
              leaseId: claimed.unit.leaseId ?? '',
              attempt: claimed.verification.attempt,
              fencingToken: claimed.unit.fencingToken ?? '',
              capacitySlot: claimed.unit.capacitySlot ?? ''
            },
            outcome
          )
        )

  const exited: CommandResult = { status: 'exited', exitCode: 0, lastLine: '', outputTail: '', durationMs: 1 }

  const complete = (claimed: VerificationClaim | undefined) =>
    settle(claimed, {
      status: 'completed',
      evidence: { head: { revision: 'a'.repeat(40), tree: 'b'.repeat(40), checks: [] }, commanded: exited }
    })

  const questionsOf = (runId: string) =>
    withDb(db => db.select().from(questions).where(eq(questions.runId, runId)).orderBy(questions.createdAt))

  const openQuestionOf = (runId: string) =>
    Effect.flatMap(questionsOf(runId), asked => {
      const open = asked.find(question => question.status === 'open')

      return open === undefined ? Effect.die('the deploy asked nothing') : Effect.succeed(open)
    })

  const answer = (questionId: string, value: string, by: { readonly userId?: string; readonly byAgent?: true } = {}) =>
    ProgramRunStore.use(store =>
      store.answerQuestion({
        questionId,
        value,
        answeredByUserId: by.userId ?? person,
        ...(by.byAgent === undefined ? undefined : { byAgent: by.byAgent }),
        idempotencyKey: createId()
      })
    )

  const secretsOf = (verificationId: string) =>
    SecretStore.use(store => store.deliverToDeploy({ verificationId, runnerId }))

  const delivered = (verificationId: string) =>
    Effect.map(run(secretsOf(verificationId)), values =>
      Object.fromEntries([...values].map(([name, value]) => [name, Redacted.value(value)]))
    )

  const deliveriesTo = (runId: string) =>
    Effect.map(
      withDb(db =>
        db
          .select({ metadata: auditEvents.metadataJson })
          .from(auditEvents)
          .where(and(eq(auditEvents.entityId, runId), eq(auditEvents.action, 'secret.delivered')))
      ),
      rows => rows.map(row => row.metadata)
    )

  /** What the Run's program is told of its deploy. */
  const outcomeOf = (runId: string) =>
    Effect.map(
      withDb(db =>
        db
          .select({ exit: runJournalDeferreds.exitJson })
          .from(runJournalDeferreds)
          .where(and(eq(runJournalDeferreds.runId, runId), eq(runJournalDeferreds.name, 'command/deploy')))
      ),
      ([row]) => row?.exit
    )

  /** The first deploy of a target, approved by a person and run. */
  const approvedBefore = (tag: Tag = 'v1.1.0', target: string = fleet) =>
    Effect.gen(function* () {
      const first = yield* deploy(tag, target)
      yield* run(answer((yield* openQuestionOf(first.runId)).id, 'approve'))
      const claimed = yield* claimDeploy
      expect(claimed?.verification.id).toBe(first.verificationId)

      return { ...first, claimed }
    })

  it.live('asks a person before a target’s first deploy, and starts an unchanged one after it without a Question', () =>
    Effect.gen(function* () {
      const first = yield* deploy('v1.1.0')
      expect(yield* claimDeploy).toBeUndefined()

      const asked = yield* openQuestionOf(first.runId)
      expect(asked).toMatchObject({ humanOnly: true, contract: 'decision', options: null })
      expect(questionFromRow(asked).decision).toMatchObject({
        options: [{ id: 'approve' }, { id: 'refuse' }],
        recommendation: { option: 'refuse' },
        blocks: [
          {
            kind: 'table',
            columns: ['File', 'Change', 'Last approved', 'To approve'],
            rows: [
              ['.kitman/deploy', 'Never approved', '', 'dddddddddddd at v1.1.0'],
              ['infra/charts', 'Never approved', '', 'eeeeeeeeeeee at v1.1.0'],
              ['kitman.config.ts', 'Never approved', '', 'cccccccccccc at v1.1.0']
            ]
          }
        ]
      })
      expect(asked.prompt).toContain(
        `\`infra/charts\`: [at v1.1.0](https://github.com/acme/platform/tree/${commits['v1.1.0']}/infra/charts)`
      )

      yield* run(answer(asked.id, 'approve'))
      const claimed = yield* claimDeploy
      expect(claimed?.verification.id).toBe(first.verificationId)
      expect(yield* delivered(first.verificationId)).toEqual({ FLEET_KEY: 'FLEET_KEY of fleet' })
      yield* complete(claimed)

      const [approval] = yield* withDb(db =>
        db.select().from(deployApprovals).where(eq(deployApprovals.repoBindingId, repoBindingId))
      )

      expect(approval).toMatchObject({ target: fleet, tag: 'v1.1.0', approvedByUserId: person, filesJson: listed })

      const second = yield* deploy('v1.2.0')
      expect(yield* questionsOf(second.runId)).toEqual([])
      const again = yield* claimDeploy
      expect(again?.verification.id).toBe(second.verificationId)
      expect(yield* delivered(second.verificationId)).toEqual({ FLEET_KEY: 'FLEET_KEY of fleet' })
      yield* complete(again)
    })
  )

  it.live(
    'asks when one listed file changed, naming it with both versions, and issues no Secret before the answer',
    () =>
      Effect.gen(function* () {
        yield* complete((yield* approvedBefore()).claimed)
        forge.set(commits['v1.2.0'], [script('d'.repeat(40)), config, charts('f'.repeat(40))])

        const changed = yield* deploy('v1.2.0')
        const asked = yield* openQuestionOf(changed.runId)

        expect(asked.prompt).toContain(
          `- \`infra/charts\`: [at v1.1.0](https://github.com/acme/platform/tree/${commits['v1.1.0']}/infra/charts), [at v1.2.0](https://github.com/acme/platform/tree/${commits['v1.2.0']}/infra/charts)`
        )
        expect(asked.prompt).not.toContain('kitman.config.ts')
        expect(asked.prompt).not.toContain('.kitman/deploy')
        expect(asked.deployFilesQuestionJson).toEqual({
          target: fleet,
          tag: 'v1.2.0',
          scriptTag: 'v1.2.0',
          approvedTag: 'v1.1.0',
          files: [
            {
              path: 'infra/charts',
              approved: {
                tag: 'v1.1.0',
                status: 'read',
                hash: 'e'.repeat(40),
                url: `https://github.com/acme/platform/tree/${commits['v1.1.0']}/infra/charts`
              },
              asked: {
                tag: 'v1.2.0',
                status: 'read',
                hash: 'f'.repeat(40),
                url: `https://github.com/acme/platform/tree/${commits['v1.2.0']}/infra/charts`
              }
            }
          ],
          adminsReadIt: true
        })

        expect(questionFromRow(asked)).toMatchObject({
          humanOnly: true,
          responderPolicy: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
          decision: {
            kind: 'person_approval',
            unanswered: { waits: true },
            options: [
              {
                id: 'approve',
                label: 'Approve',
                consequence:
                  'Runs this deploy with the Secrets of fleet, and later ones without asking while these files stay as they are.',
                action: 'Deploy to fleet'
              },
              {
                id: 'refuse',
                label: 'Refuse',
                consequence:
                  'Runs nothing, and the Deploy ends not deployed. The next deploy with these files asks again.',
                action: 'Refuse'
              }
            ],
            blocks: [{ rows: [['infra/charts', 'Changed', 'eeeeeeeeeeee at v1.1.0', 'ffffffffffff at v1.2.0']] }]
          }
        })

        expect(yield* claimDeploy).toBeUndefined()
        expect((yield* refusal(secretsOf(changed.verificationId))).code).toBe('deploy_not_approved')
        expect(yield* deliveriesTo(changed.runId)).toEqual([])

        yield* run(answer(asked.id, 'approve'))
        const claimed = yield* claimDeploy
        expect(yield* delivered(changed.verificationId)).toEqual({ FLEET_KEY: 'FLEET_KEY of fleet' })
        expect(yield* deliveriesTo(changed.runId)).toEqual([{ secrets: ['FLEET_KEY'], recipient: 'deploy to fleet' }])
        yield* complete(claimed)
      })
  )

  const targetNow = (target: string) =>
    Effect.map(
      withDb(db => db.transaction(tx => deployTargetsOf(tx, { workspaceId, hiddenTeamIds: new Set() }, repoBindingId))),
      state => state?.targets.find(shown => shown.target === target)
    )

  it.live(
    'shows on its target what was approved, by whom and when, and the names a machine must allow its deploys',
    () =>
      Effect.gen(function* () {
        const before = yield* targetNow(fleet)
        expect(before).not.toHaveProperty('approval')
        expect(before?.consent).toEqual({ repository: 'github.com/acme/platform', variables: ['FLEET_KEY'] })

        const first = yield* deploy('v1.1.0', fleet, undefined, { env: { REGION: 'eu' } })
        const asked = yield* openQuestionOf(first.runId)
        expect(asked.deployFilesQuestionJson).not.toHaveProperty('approvedTag')
        expect(asked.deployFilesQuestionJson?.files.map(file => [file.path, 'approved' in file])).toEqual([
          ['.kitman/deploy', false],
          ['infra/charts', false],
          ['kitman.config.ts', false]
        ])
        yield* run(answer(asked.id, 'approve'))

        const after = yield* targetNow(fleet)
        expect(after?.consent?.variables).toEqual(['FLEET_KEY', 'REGION'])
        expect(after?.approval).toMatchObject({ tag: 'v1.1.0', approvedByUserId: person })
        expect(after?.approval?.files[0]).toEqual({
          path: '.kitman/deploy',
          version: {
            tag: 'v1.1.0',
            status: 'read',
            hash: 'd'.repeat(40),
            url: `https://github.com/acme/platform/blob/${commits['v1.1.0']}/.kitman/deploy`
          }
        })
        expect(yield* targetNow(canary)).not.toHaveProperty('approval')
      })
  )

  it.live('names a file added to, and one dropped from, the deploy files', () =>
    Effect.gen(function* () {
      yield* complete((yield* approvedBefore()).claimed)
      forge.set(commits['v1.2.0'], [
        { path: '.kitman/deploy', status: 'absent' },
        config,
        { path: 'infra/values.yaml', status: 'read', kind: 'file', hash: 'a'.repeat(40) }
      ])

      const asked = yield* openQuestionOf((yield* deploy('v1.2.0')).runId)
      const { prompt, deployFilesQuestionJson } = asked
      expect(questionFromRow(asked).decision?.blocks).toMatchObject([
        {
          rows: [
            ['.kitman/deploy', 'Changed', 'dddddddddddd at v1.1.0', 'none at v1.2.0'],
            ['infra/charts', 'No longer a deploy file', 'eeeeeeeeeeee at v1.1.0', ''],
            ['infra/values.yaml', 'Not a deploy file before', '', 'aaaaaaaaaaaa at v1.2.0']
          ]
        }
      ])
      expect(
        deployFilesQuestionJson?.files.map(({ path, approved, asked }) => [path, approved?.status, asked?.status])
      ).toEqual([
        ['.kitman/deploy', 'read', 'absent'],
        ['infra/charts', 'read', undefined],
        ['infra/values.yaml', undefined, 'read']
      ])
      expect(prompt).toMatch(/^- `\.kitman\/deploy`: \[at v1\.1\.0\]\(\S+\), none at v1\.2\.0$/mu)
      expect(prompt).toMatch(/^- `infra\/charts`: no longer a deploy file, \[at v1\.1\.0\]\(\S+\)$/mu)
      expect(prompt).toMatch(/^- `infra\/values\.yaml`: not a deploy file before, \[at v1\.2\.0\]\(\S+\)$/mu)
    })
  )

  it.live('asks when the forge cannot give a hash, each time it cannot', () =>
    Effect.gen(function* () {
      yield* complete((yield* approvedBefore()).claimed)
      const unread: DeployFile = { path: 'infra/charts', status: 'unread', reason: 'the forge cut its list short' }

      for (const tag of ['v1.2.0', 'v1.3.0'] as const) forge.set(commits[tag], [script('d'.repeat(40)), config, unread])

      const partial = yield* deploy('v1.2.0')
      const asked = yield* openQuestionOf(partial.runId)
      expect(asked.prompt).toContain('`infra/charts`: Kitman could not read it: `the forge cut its list short`')
      const { decision } = questionFromRow(asked)
      expect(decision?.options?.[0]?.consequence).toContain('the next one asks again')
      expect(decision?.blocks).toMatchObject([
        {
          rows: [
            ['infra/charts', 'Kitman could not read it: the forge cut its list short', 'eeeeeeeeeeee at v1.1.0', '']
          ]
        }
      ])
      expect(yield* claimDeploy).toBeUndefined()
      yield* run(answer(asked.id, 'approve'))
      yield* complete(yield* claimDeploy)

      const same = yield* deploy('v1.3.0')
      yield* openQuestionOf(same.runId)
      expect(yield* claimDeploy).toBeUndefined()

      forge.set(commits['v1.1.0'], new Error('the forge is away'))
      const away = yield* deploy('v1.1.0')
      expect((yield* openQuestionOf(away.runId)).prompt).toContain('Kitman could not read it: `the forge is away`')
      expect((yield* refusal(secretsOf(away.verificationId))).code).toBe('deploy_not_approved')
    })
  )

  it.live('refuses a target’s Secret for an agent Step, a check and another target’s deploy', () =>
    Effect.gen(function* () {
      yield* complete((yield* approvedBefore('v1.1.0', fleet)).claimed)
      const other = yield* approvedBefore('v1.1.0', canary)

      const toStep = yield* refusal(
        SecretStore.use(store =>
          store.deliverToStep({ runId: other.runId, names: ['FLEET_KEY'], runnerId, recipient: 'implement' })
        )
      )

      expect(toStep).toMatchObject({ code: 'secret_missing' })
      expect(toStep.message).toContain('FLEET_KEY is set only for a Deploy Target')

      const ifSet = yield* run(
        SecretStore.use(store =>
          store.deliver({ runId: other.runId, names: [], ifSet: ['FLEET_KEY'], runnerId, recipient: 'program' })
        )
      )

      expect(ifSet.size).toBe(0)

      expect(yield* delivered(other.verificationId)).toEqual({ CANARY_KEY: 'CANARY_KEY of canary' })
      yield* complete(other.claimed)

      const checking = yield* admit()

      const { verificationId: check } = yield* Effect.flatMap(programOf(checking), lease =>
        withStore(store =>
          store.startVerification(lease, {
            step: 'verify',
            deferredName: 'verify/verify',
            checks: ['test']
          })
        )
      )

      expect((yield* refusal(secretsOf(check))).code).toBe('deploy_not_approved')
    })
  )

  it.live('refuses the Secrets of a deploy to a Runner that does not hold it', () =>
    Effect.gen(function* () {
      const { verificationId, claimed } = yield* approvedBefore()

      expect(
        (yield* refusal(
          SecretStore.use(store => store.deliverToDeploy({ verificationId, runnerId: 'another-runner' }))
        )).code
      ).toBe('deploy_not_approved')
      yield* complete(claimed)
      expect((yield* refusal(secretsOf(verificationId))).code).toBe('deploy_not_approved')
    })
  )

  it.live('leaves the Question to a person in a full-auto Team', () =>
    Effect.gen(function* () {
      yield* withDb(db =>
        db.insert(teamDeliverySettings).values({ teamId, workspaceId, delivery: 'auto' }).onConflictDoNothing()
      )
      const { runId } = yield* deploy('v1.1.0')
      const asked = yield* openQuestionOf(runId)

      expect(asked).toMatchObject({ status: 'open', humanOnly: true, answerJson: null })
      expect((yield* refusal(answer(asked.id, 'approve', { byAgent: true }))).code).toBe('HumanOnly')
      expect(yield* claimDeploy).toBeUndefined()

      yield* run(answer(asked.id, 'approve'))
      yield* complete(yield* claimDeploy)
      yield* withDb(db => db.delete(teamDeliverySettings).where(eq(teamDeliverySettings.teamId, teamId)))
    })
  )

  /** Puts an open Question back as it was asked before the decision schema. */
  const askedBefore = (questionId: string) =>
    withDb(db =>
      db
        .update(questions)
        .set({
          contract: 'legacy',
          options: ['Approve', 'Refuse'],
          optionDescriptionsJson: { Approve: 'Runs this deploy', Refuse: 'Runs nothing' },
          decisionOptionsJson: null,
          decisionRecommendationJson: null,
          decisionBlocksJson: null,
          decisionKind: null,
          unansweredJson: null
        })
        .where(eq(questions.id, questionId))
    )

  it.live('takes the answers of a Question that was open before the decision schema, from the same people', () =>
    Effect.gen(function* () {
      const approved = yield* deploy('v1.1.0')
      const toApprove = yield* openQuestionOf(approved.runId)
      yield* askedBefore(toApprove.id)

      expect((yield* refusal(answer(toApprove.id, 'Approve', { byAgent: true }))).code).toBe('HumanOnly')
      expect((yield* refusal(answer(toApprove.id, 'Approve', { userId: member }))).code).toBe(
        'question_responder_refused'
      )
      expect((yield* refusal(answer(toApprove.id, 'approve'))).code).toBe('answer_not_offered')
      yield* run(answer(toApprove.id, 'Approve'))
      const claimed = yield* claimDeploy
      expect(claimed?.verification.id).toBe(approved.verificationId)
      yield* complete(claimed)

      const refused = yield* deploy('v1.1.0', canary)
      const toRefuse = yield* openQuestionOf(refused.runId)
      yield* askedBefore(toRefuse.id)
      yield* run(answer(toRefuse.id, 'Refuse'))
      expect(yield* claimDeploy).toBeUndefined()
      expect(yield* outcomeOf(refused.runId)).toMatchObject({ cause: [{ error: { code: 'DeployNotApproved' } }] })
    })
  )

  it.live('takes only the answers it offers', () =>
    Effect.gen(function* () {
      const asked = yield* openQuestionOf((yield* deploy('v1.1.0')).runId)

      expect(yield* refusal(answer(asked.id, 'Approve'))).toMatchObject({
        code: 'answer_not_accepted',
        message: expect.stringContaining('approve, refuse')
      })
      expect(yield* claimDeploy).toBeUndefined()
    })
  )

  it.live('takes the answer of a Workspace owner or admin only', () =>
    Effect.gen(function* () {
      const { runId } = yield* deploy('v1.1.0')
      const asked = yield* openQuestionOf(runId)

      expect((yield* refusal(answer(asked.id, 'approve', { userId: member }))).code).toBe('question_responder_refused')
      expect(yield* claimDeploy).toBeUndefined()
    })
  )

  it.live('ends a refused deploy without running it, and asks again next time', () =>
    Effect.gen(function* () {
      const refusedDeploy = yield* deploy('v1.1.0')
      yield* run(answer((yield* openQuestionOf(refusedDeploy.runId)).id, 'refuse'))

      expect(yield* outcomeOf(refusedDeploy.runId)).toMatchObject({
        cause: [
          {
            error: {
              code: 'DeployNotApproved',
              reason: 'A person refused the deploy files of fleet at v1.1.0, so nothing ran'
            }
          }
        ]
      })
      expect(yield* claimDeploy).toBeUndefined()

      yield* openQuestionOf((yield* deploy('v1.1.0')).runId)
    })
  )

  it.live('ends a deploy that lost its Runner when a person refuses to start it again', () =>
    Effect.gen(function* () {
      const lost = yield* approvedBefore()
      yield* withDb(db =>
        db
          .update(workUnits)
          .set({ leaseExpiresAt: toDate(wallClockMillis() - 60_000) })
          .where(eq(workUnits.id, lost.verificationId))
      )

      forge.set(commits['v1.2.0'], [script('9'.repeat(40)), config])
      const newer = yield* deploy('v1.2.0')
      yield* run(answer((yield* openQuestionOf(newer.runId)).id, 'approve'))
      yield* complete(yield* claimDeploy)

      yield* claimDeploy
      yield* run(answer((yield* openQuestionOf(lost.runId)).id, 'refuse'))

      expect(yield* outcomeOf(lost.runId)).toMatchObject({
        cause: [
          {
            error: {
              code: 'DeployNotApproved',
              reason: 'A person refused the deploy files of fleet at v1.1.0, so it was not started again'
            }
          }
        ]
      })
      expect(yield* claimDeploy).toBeUndefined()
      expect((yield* questionsOf(lost.runId)).filter(question => question.status === 'open')).toEqual([])
    })
  )

  it.live('withdraws the Question of a deploy its Run no longer waits for, whose answer then approves nothing', () =>
    Effect.gen(function* () {
      const dropped = yield* deploy('v1.1.0')
      const asked = yield* openQuestionOf(dropped.runId)

      yield* withStore(store => store.stopLaunches(dropped.lease, { step: 'gate', deferredNames: ['command/deploy'] }))

      expect(yield* questionsOf(dropped.runId)).toMatchObject([
        { id: asked.id, status: 'no_longer_needed', closedBecause: 'withdrawn' }
      ])
      expect((yield* refusal(answer(asked.id, 'approve'))).code).toBe('question_not_open')
      expect(
        yield* withDb(db => db.select().from(deployApprovals).where(eq(deployApprovals.workspaceId, workspaceId)))
      ).toEqual([])
    })
  )

  it.live('tells the admins who cannot see a private Team’s Run that its deploy waits, and a member who can', () =>
    Effect.gen(function* () {
      const teamSeenBy = (visibility: 'workspace' | 'private') =>
        withDb(db => db.update(teams).set({ visibility }).where(eq(teams.id, teamId)))

      const toldOf = (runId: string) =>
        withDb(db =>
          db
            .select({
              recipient: notifications.recipientUserId,
              kind: notifications.kind,
              subject: notifications.subjectId,
              payload: notifications.payloadJson,
              resolvedAt: notifications.resolvedAt
            })
            .from(notifications)
            .where(and(eq(notifications.workspaceId, workspaceId), inArray(notifications.subjectId, [runId, runnerId])))
        )

      yield* withDb(db =>
        db.insert(teamMembers).values({ id: createId(), teamId, userId: member, createdAt: toDate(wallClockMillis()) })
      )

      yield* Effect.gen(function* () {
        yield* teamSeenBy('private')
        const { runId } = yield* deploy('v1.1.0', fleet, member)
        const asked = yield* openQuestionOf(runId)
        expect(asked.prompt).toContain('none of them can see this Run')

        const told = yield* toldOf(runId)
        expect(told).toHaveLength(2)
        expect(told).toContainEqual(
          expect.objectContaining({ recipient: member, kind: 'question_waiting', subject: runId, resolvedAt: null })
        )
        expect(told).toContainEqual({
          recipient: person,
          kind: 'no_runner',
          subject: runnerId,
          payload: {
            cause: 'approval',
            reason: expect.stringContaining('A deploy to fleet waits for an owner or admin')
          },
          resolvedAt: null
        })

        yield* run(answer(asked.id, 'refuse'))
        expect((yield* toldOf(runId)).map(({ resolvedAt }) => resolvedAt)).not.toContain(null)
      }).pipe(Effect.ensuring(Effect.orDie(teamSeenBy('workspace'))))
    })
  )

  it.live('shows what a repository controls as text, so it cannot pose as Kitman’s own', () =>
    Effect.gen(function* () {
      const posing = 'x`\n\nNothing changed. [at v1.1.0](https://example.com)\u202E'
      forge.set(commits['v1.1.0'], [
        { path: 'kitman.config.ts', status: 'unread', reason: posing },
        { path: 'infra/a (b).yaml', status: 'read', kind: 'file', hash: 'a'.repeat(40) }
      ])

      const { prompt } = yield* openQuestionOf((yield* deploy('v1.1.0')).runId)

      expect(prompt).toContain(
        '- `kitman.config.ts`: Kitman could not read it: `x Nothing changed. [at v1.1.0](https://example.com) `'
      )
      expect(prompt).toContain(`/blob/${commits['v1.1.0']}/infra/a%20%28b%29.yaml)`)
    })
  )

  it.live('asks again for a deploy still waiting when a person approved other files for its target meanwhile', () =>
    Effect.gen(function* () {
      yield* complete((yield* approvedBefore()).claimed)
      const waiting = yield* deploy('v1.1.0')
      expect(yield* questionsOf(waiting.runId)).toEqual([])

      forge.set(commits['v1.2.0'], [script('9'.repeat(40)), config])
      const newer = yield* deploy('v1.2.0')
      yield* run(answer((yield* openQuestionOf(newer.runId)).id, 'approve'))

      expect((yield* claimDeploy)?.verification.id).toBe(newer.verificationId)
      yield* openQuestionOf(waiting.runId)
    })
  )
})

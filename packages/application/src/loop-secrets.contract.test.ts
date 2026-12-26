import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  createId,
  JournalChildFailed,
  journalFailure,
  JournalStepFailed,
  journalSuccess,
  mintStepCredential
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  auditEvents,
  members,
  organizations,
  repoBindings,
  resourceClaims,
  runJournalActivities,
  runJournalDeferreds,
  teams,
  runArtifacts,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  teamDeliverySettings,
  users,
  workUnits
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { and, eq, sql } from 'drizzle-orm'
import { TasksLive } from '@kitman/tasks/infrastructure'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { KitStore, KitStoreLive } from './kit.store'
import { ProgramRunStore, ProgramRunStoreLive, type ClaimedOrchestration } from './program-run.store'
import { RunService, RunServiceLive } from './run.service'
import { secretKeyringFrom } from './secret-keyring'
import { newTestKey, oldTestKey } from './secret-keyring.fixture'
import { SecretStore, SecretStoreLive } from './secret.store'
import { redactStoredFailureSummaries } from './stored-failure-summaries'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `loop-secrets-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const ownerId = `${id}-owner`

const runnerId = `${id}-runner`

const teamLoop = `${id}-team-loop`

const unsetLoop = `${id}-unset-loop`

const workspaceLoop = `${id}-workspace-loop`

const deployLoop = `${id}-deploy-loop`

const workspaceValue = `workspace-${createId()}`

const teamValue = `team-${createId()}`

const stepCredentialSecret = 'loop-secrets-step-secret'

const keyring = `${newTestKey},${oldTestKey}`

const owner = { actorType: 'human' as const, actorId: ownerId, userId: ownerId, workspaceRole: 'owner' }

const loop = (loopId: string, secrets: readonly string[], capabilities: readonly string[] = ['agent_work']) => ({
  id: loopId,
  title: loopId,
  input: { type: 'object' },
  output: {},
  agents: { writer: 'writer' },
  checkout: 'none',
  when: [],
  offers: [],
  capabilities: [...capabilities],
  secrets
})

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const teamId = `${id}-team`

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db
    .insert(teams)
    .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })
  yield* db.insert(users).values({ id: ownerId, name: ownerId, email: `${ownerId}@example.com` })
  yield* db
    .insert(members)
    .values({ id: `${ownerId}-member`, organizationId: workspaceId, userId: ownerId, role: 'owner', createdAt: now })
  yield* db.insert(agentHosts).values({ id: `${id}-host`, createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: `${runnerId}-agent`,
    name: 'runner',
    hostId: `${id}-host`,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId }),
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: runnerId,
    workspaceId,
    agentIdentityId: `${runnerId}-agent`,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: runnerId,
    status: 'active',
    capabilitiesJson: {
      harnesses: ['pi'],
      configWriters: [],
      sandboxBackends: ['host'],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: [],
      resourceLimits: {},
      profile: true
    },
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runnerReplicas).values({
    id: `${runnerId}-replica`,
    workspaceId,
    runnerId,
    name: runnerId,
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: {},
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })

  yield* db.insert(repoBindings).values({
    id: `${id}-repo`,
    workspaceId,
    teamId,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: `acme-${id}`,
    name: 'platform',
    defaultTargetBranch: 'main',
    createdAt: now,
    updatedAt: now
  })

  const store = yield* SecretStore

  yield* store.set({ workspaceId, name: 'SHARED', value: Redacted.make(workspaceValue), actor: owner })
  yield* store.set({ workspaceId, name: 'WORKSPACE_ONLY', value: Redacted.make(workspaceValue), actor: owner })
  yield* store.set({ workspaceId, teamId, name: 'SHARED', value: Redacted.make(teamValue), actor: owner })
})

contract('Loop Secrets against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))

  const secretStore = SecretStoreLive.pipe(
    Layer.provide(Layer.merge(database, secretKeyringFrom(Redacted.make(keyring))))
  )

  const withSecrets = Layer.merge(database, secretStore)

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      withSecrets,
      ProgramRunStoreLive.pipe(Layer.provide(withSecrets)),
      RunServiceLive.pipe(Layer.provide(withSecrets)),
      KitStoreLive.pipe(Layer.provide(database))
    )
  )

  type Services = KitmanDb | SecretStore | ProgramRunStore | RunService | KitStore

  const run = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

  const refusal = <A>(effect: Effect.Effect<A, Error, Services>) =>
    run(Effect.flip(effect)).pipe(
      Effect.map(error => ({
        code: error instanceof ApplicationError ? error.code : undefined,
        message: error.message
      }))
    )

  const build = (name: string, scope: { readonly teamId?: string }, loops: readonly ReturnType<typeof loop>[]) =>
    Effect.gen(function* () {
      const bytes = crypto.getRandomValues(new Uint8Array(64))
      const digest = digestSha256(bytes, 'hex')
      yield* KitStore.use(store => store.uploadBundle({ bundle: bytes, digest }))

      return {
        workspaceId,
        ...scope,
        name,
        digest,
        declarations: { loops, agents: {} },
        protocolVersion: 1,
        provenance: { clean: true },
        expectedVersion: null,
        actor: owner
      }
    })

  const teamKit = build(`@acme/${id}-team`, { teamId }, [
    loop(teamLoop, ['SHARED']),
    loop(unsetLoop, ['WORKSPACE_ONLY', 'UNSET'])
  ])

  const workspaceKit = build(`@acme/${id}-workspace`, {}, [
    loop(workspaceLoop, ['SHARED', 'WORKSPACE_ONLY']),
    loop(deployLoop, ['SHARED'], ['publish_release'])
  ])

  const admit = (loopId: string) =>
    ProgramRunStore.use(store =>
      store.admit({
        workspaceId,
        teamId,
        loop: loopId,
        input: {},
        actor: { actorType: 'human', actorId: ownerId },
        requestedByUserId: ownerId
      })
    )

  const delivered = (runId: string, names?: readonly string[]) =>
    run(
      SecretStore.use(store =>
        store.deliver({ runId, runnerId, recipient: 'program', ...(names === undefined ? undefined : { names }) })
      )
    ).pipe(Effect.map(opened => Object.fromEntries([...opened].map(([name, value]) => [name, Redacted.value(value)]))))

  const leaseOf = (claimed: ClaimedOrchestration) => ({
    workUnitId: claimed.id,
    leaseOwnerId: claimed.lease.leaseOwnerId,
    runnerReplicaId: claimed.lease.runnerReplicaId,
    leaseId: claimed.lease.leaseId,
    attempt: claimed.lease.attempt,
    fencingToken: claimed.lease.fencingToken,
    capacitySlot: claimed.lease.capacitySlot
  })

  /** Claims pending orchestrations until `runId`'s, as earlier tests leave theirs pending. */
  const claimRun = (runId: string) =>
    Effect.gen(function* () {
      for (let slot = 1; slot <= 5; slot += 1) {
        const claimed = yield* ProgramRunStore.use(store =>
          store.claimOrchestration({
            workspaceId,
            teamIds: [teamId],
            runnerId,
            runnerReplicaId: `${runnerId}-replica`,
            capacitySlot: `slot-${slot}`,
            idempotencyKey: createId()
          })
        )

        if (claimed === undefined || claimed.runId === runId) return claimed
      }

      return undefined
    })

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        yield* seed
        const team = yield* teamKit
        const workspace = yield* workspaceKit

        yield* KitStore.use(store => Effect.andThen(store.deploy(team), store.deploy(workspace)))
      })
    )
  )

  afterAll(() => runtime.dispose())

  it.live("the plan warns about each declared Secret with no value in the Kit's layer", () =>
    Effect.gen(function* () {
      const plan = (request: Effect.Success<typeof teamKit>) => KitStore.use(store => store.plan(request))
      const team = yield* run(Effect.flatMap(teamKit, plan))
      const workspace = yield* run(Effect.flatMap(workspaceKit, plan))

      expect(team.secretsWithoutValue).toEqual(['UNSET', 'WORKSPACE_ONLY'])
      expect(workspace.secretsWithoutValue).toEqual([])
    })
  )

  it.live("a Team Kit's Loop gets only its Team's Secrets, and admission names those it cannot get", () =>
    Effect.gen(function* () {
      const refused = yield* refusal(admit(unsetLoop))

      expect(refused.code).toBe('secret_missing')
      expect(refused.message).toContain('WORKSPACE_ONLY, UNSET')

      const admitted = yield* run(admit(teamLoop))

      expect(yield* delivered(admitted.id)).toEqual({ SHARED: teamValue })
      expect(
        yield* refusal(
          SecretStore.use(store =>
            store.deliver({ runId: admitted.id, names: ['WORKSPACE_ONLY'], runnerId, recipient: 'write' })
          )
        )
      ).toMatchObject({ code: 'secret_missing' })
    })
  )

  it.live(
    "a Workspace Kit's Loop takes the Team's value before the Workspace's, and delivery is audited without values",
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit(workspaceLoop))

        expect(yield* delivered(admitted.id)).toEqual({ SHARED: teamValue, WORKSPACE_ONLY: workspaceValue })

        const audited = yield* run(
          KitmanDb.use(db =>
            db
              .select({ metadata: auditEvents.metadataJson, actorId: auditEvents.actorId })
              .from(auditEvents)
              .where(and(eq(auditEvents.action, 'secret.delivered'), eq(auditEvents.entityId, admitted.id)))
          )
        )

        expect(audited).toEqual([
          { actorId: runnerId, metadata: { secrets: ['SHARED', 'WORKSPACE_ONLY'], recipient: 'program' } }
        ])
      })
  )

  it.live("records a Run's Deploy without its Secret values, taken out before the detail is cut", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit(deployLoop))
      const claimed = yield* run(claimRun(admitted.id))

      if (claimed === undefined) return yield* Effect.die('the deploy Run was not offered')

      const deploy = yield* run(
        ProgramRunStore.use(store =>
          store.recordDeploy(leaseOf(claimed), {
            step: 'record',
            target: 'production',
            tag: `v1-${teamValue}`,
            revision: `sha-${teamValue}`,
            status: 'failed',
            detail: `${'x'.repeat(995)}${teamValue}`
          })
        )
      )

      expect(deploy).toMatchObject({ tag: 'v1-[Secret SHARED]', revision: 'sha-[Secret SHARED]' })
      expect(deploy.detail).toBe(`${'x'.repeat(995)}[Secr`)
    })
  )

  it.live("stores a Run's Output, an agent Output and an artifact without its Secret values", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit(workspaceLoop))
      const claimed = yield* run(claimRun(admitted.id))

      expect(claimed?.runId).toBe(admitted.id)

      if (claimed === undefined) return
      const lease = leaseOf(claimed)

      expect(
        yield* refusal(
          ProgramRunStore.use(store =>
            store.startAgentStep(lease, {
              step: 'undeclared',
              deferredName: 'agent_work/undeclared',
              role: 'writer',
              agentId: 'writer',
              prompt: 'Write',
              outputSchema: { type: 'object' },
              secrets: ['UNSET']
            })
          )
        )
      ).toMatchObject({ code: 'capability_denied' })

      const { stepAttemptId } = yield* run(
        ProgramRunStore.use(store =>
          store.startAgentStep(lease, {
            step: 'write',
            deferredName: 'agent_work/write',
            role: 'writer',
            agentId: 'writer',
            prompt: 'Write',
            outputSchema: { type: 'object' },
            secrets: ['SHARED']
          })
        )
      )

      yield* run(
        ProgramRunStore.use(store =>
          store.storeArtifact(lease, {
            step: 'report',
            kind: 'report',
            title: `Report for ${teamValue}`,
            text: `The token is ${teamValue}.`,
            data: { token: teamValue, nested: [`${workspaceValue}!`] }
          })
        )
      )

      const step = yield* run(
        ProgramRunStore.use(store =>
          store.claimAgentStep({
            workspaceId,
            pool: 'io',
            teamIds: [teamId],
            runnerId,
            runnerReplicaId: `${runnerId}-replica`,
            capacitySlot: 'slot-agent',
            idempotencyKey: createId(),
            harnesses: ['pi'],
            defaultHarness: 'pi',
            sandboxBackends: ['host'],
            readsProfiles: true
          })
        )
      )

      expect(step?.attempt.id).toBe(stepAttemptId)
      expect(step?.launch.secrets).toEqual(['SHARED'])

      if (step?.unit.leaseId === undefined || step.unit.leaseId === null || step.unit.fencingToken === null) return

      const credential = mintStepCredential(stepCredentialSecret, {
        stepAttemptId,
        leaseId: step.unit.leaseId,
        fencingToken: step.unit.fencingToken
      })

      yield* run(
        RunService.use(service =>
          Effect.andThen(
            service.recordStepBrief?.({
              attemptId: stepAttemptId,
              brief: { stepAttemptId, harness: 'pi', prompt: 'Write', outputSchema: { type: 'object' } }
            }) ?? Effect.void,
            service.submitStepOutput?.({
              attemptId: stepAttemptId,
              credential,
              secret: stepCredentialSecret,
              output: { summary: `Used ${teamValue}` }
            }) ?? Effect.void
          )
        )
      )

      yield* run(
        ProgramRunStore.use(store => store.finish(lease, { status: 'completed', output: { echoed: teamValue } }))
      )

      const stored = yield* run(
        KitmanDb.use(db =>
          Effect.all({
            artifacts: db
              .select({ title: runArtifacts.title, text: runArtifacts.text, dataJson: runArtifacts.dataJson })
              .from(runArtifacts)
              .where(eq(runArtifacts.runId, admitted.id)),
            run: db.select({ output: runs.outputJson }).from(runs).where(eq(runs.id, admitted.id)),
            journal: ProgramRunStore.use(store => store.journal(admitted.id))
          })
        )
      )

      const text = encodeUnknownJsonStringSync(stored)

      expect(text).not.toContain(teamValue)
      expect(text).not.toContain(workspaceValue)
      expect(stored.run).toEqual([{ output: { echoed: '[Secret SHARED]' } }])
      expect(stored.artifacts[0]).toMatchObject({
        title: 'Report for [Secret SHARED]',
        text: 'The token is [Secret SHARED].',
        dataJson: { token: '[Secret SHARED]', nested: ['[Secret WORKSPACE_ONLY]!'] }
      })
      expect(text).toContain('Used [Secret SHARED]')

      const [submitted] = yield* run(
        KitmanDb.use(db =>
          db
            .select({ harnessRan: sql<boolean>`${stepAttempts.launchJson} ? 'harnessRan'` })
            .from(stepAttempts)
            .where(eq(stepAttempts.id, stepAttemptId))
        )
      )

      // An agent that submitted an Output ran.
      expect(submitted?.harnessRan).toBe(true)
    })
  )

  it.live("withholds a model a Step's session named with one of the Run's Secret values in it", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit(workspaceLoop))
      const claimed = yield* run(claimRun(admitted.id))

      if (claimed === undefined) return expect.fail('the Run was not claimed')

      const { stepAttemptId } = yield* run(
        ProgramRunStore.use(store =>
          store.startAgentStep(leaseOf(claimed), {
            step: 'write',
            deferredName: 'agent_work/write',
            role: 'writer',
            agentId: 'writer',
            prompt: 'Write',
            outputSchema: { type: 'object' },
            secrets: ['SHARED']
          })
        )
      )

      const step = yield* run(
        ProgramRunStore.use(store =>
          store.claimAgentStep({
            workspaceId,
            pool: 'io',
            teamIds: [teamId],
            runnerId,
            runnerReplicaId: `${runnerId}-replica`,
            capacitySlot: 'slot-model',
            idempotencyKey: createId(),
            harnesses: ['pi'],
            defaultHarness: 'pi',
            sandboxBackends: ['host'],
            readsProfiles: true
          })
        )
      )

      if (step?.attempt.id !== stepAttemptId) return expect.fail('the Step was not claimed')

      yield* run(
        ProgramRunStore.use(store =>
          store.completeAgentStep(
            {
              workUnitId: stepAttemptId,
              leaseOwnerId: step.unit.leaseOwnerId ?? '',
              runnerReplicaId: step.unit.leaseRunnerReplicaId ?? '',
              leaseId: step.unit.leaseId ?? '',
              attempt: step.attempt.attempt,
              fencingToken: step.unit.fencingToken ?? '',
              capacitySlot: step.unit.capacitySlot ?? ''
            },
            { status: 'canceled', failureSummary: 'Stopped', tokens: 'none', ranModel: `model-${teamValue}` }
          )
        )
      )

      const [stored] = yield* run(
        KitmanDb.use(db =>
          db
            .select({ ranModel: sql<string | null>`${stepAttempts.launchJson}->>'ranModel'` })
            .from(stepAttempts)
            .where(eq(stepAttempts.id, stepAttemptId))
        )
      )

      expect(stored?.ranModel).toBeNull()
    })
  )

  it.live.each([
    { named: 'Postgres cannot store', ranModel: 'model\u0000name' },
    { named: 'shaped as a credential', ranModel: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123' },
    { named: 'with control characters', ranModel: 'opus\u001b[2J' }
  ])('settles an attempt whose session named a model $named, keeping its tokens and storing no model', ({ ranModel }) =>
    Effect.gen(function* () {
      const admitted = yield* run(admit(workspaceLoop))
      const claimed = yield* run(claimRun(admitted.id))

      if (claimed === undefined) return expect.fail('the Run was not claimed')

      const { stepAttemptId } = yield* run(
        ProgramRunStore.use(store =>
          store.startAgentStep(leaseOf(claimed), {
            step: 'write',
            deferredName: 'agent_work/write',
            role: 'writer',
            agentId: 'writer',
            prompt: 'Write',
            outputSchema: { type: 'object' }
          })
        )
      )

      const step = yield* run(
        ProgramRunStore.use(store =>
          store.claimAgentStep({
            workspaceId,
            pool: 'io',
            teamIds: [teamId],
            runnerId,
            runnerReplicaId: `${runnerId}-replica`,
            capacitySlot: `slot-unstorable-model-${createId()}`,
            idempotencyKey: createId(),
            harnesses: ['pi'],
            defaultHarness: 'pi',
            sandboxBackends: ['host'],
            readsProfiles: true
          })
        )
      )

      if (step?.attempt.id !== stepAttemptId) return expect.fail('the Step was not claimed')

      yield* run(
        ProgramRunStore.use(store =>
          store.completeAgentStep(
            {
              workUnitId: stepAttemptId,
              leaseOwnerId: step.unit.leaseOwnerId ?? '',
              runnerReplicaId: step.unit.leaseRunnerReplicaId ?? '',
              leaseId: step.unit.leaseId ?? '',
              attempt: step.attempt.attempt,
              fencingToken: step.unit.fencingToken ?? '',
              capacitySlot: step.unit.capacitySlot ?? ''
            },
            {
              status: 'canceled',
              failureSummary: 'Stopped',
              tokens: { input: 7, output: 3, cached: 0 },
              ranModel
            }
          )
        )
      )

      const [stored] = yield* run(
        KitmanDb.use(db =>
          db
            .select({
              ranModel: sql<string | null>`${stepAttempts.launchJson}->>'ranModel'`,
              inputTokens: stepAttempts.inputTokens
            })
            .from(stepAttempts)
            .where(eq(stepAttempts.id, stepAttemptId))
        )
      )

      expect(stored).toEqual({ ranModel: null, inputTokens: 7 })
    })
  )

  it.live('keeps redacting a delivered value after its Secret is replaced', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit(workspaceLoop))
      const replaced = `replaced-${createId()}`

      expect((yield* delivered(admitted.id)).WORKSPACE_ONLY).toBe(workspaceValue)

      const set = (value: string) =>
        run(
          SecretStore.use(store =>
            store.set({ workspaceId, name: 'WORKSPACE_ONLY', value: Redacted.make(value), actor: owner })
          )
        )

      yield* set(replaced)

      const redacted = yield* run(SecretStore.use(store => store.redactor(admitted.id))).pipe(
        Effect.map(redact => redact({ before: workspaceValue, after: replaced })),
        Effect.ensuring(set(workspaceValue))
      )

      expect(redacted).toEqual({ before: '[Secret WORKSPACE_ONLY]', after: '[Secret WORKSPACE_ONLY]' })
    })
  )

  it.live('rewrites a failure summary stored before writes redacted it, without its Secret values', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit(workspaceLoop))
      const token = ['ghp', 'K1tmanTestOnlyNotARealToken0000000000'].join('_')

      yield* delivered(admitted.id)

      const stored = () =>
        run(
          KitmanDb.use(db =>
            db.select({ failureSummary: runs.failureSummary }).from(runs).where(eq(runs.id, admitted.id))
          )
        ).pipe(Effect.map(([row]) => row?.failureSummary))

      yield* run(
        KitmanDb.use(db =>
          db
            .update(runs)
            .set({ failureSummary: `deploy refused ${workspaceValue} and ${token}` })
            .where(eq(runs.id, admitted.id))
        )
      )

      yield* run(redactStoredFailureSummaries({ workspaceId }))

      const rewritten = yield* stored()

      expect(rewritten).toMatch(/^deploy refused \[Secret WORKSPACE_ONLY\] and ?\[REDACTED:credential\]$/u)

      yield* run(redactStoredFailureSummaries({ workspaceId }))

      expect(yield* stored()).toBe(rewritten)
    })
  )

  it.live("rewrites a failure summary's journal and claim copies stored before writes redacted them", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit(workspaceLoop))
      const token = ['ghp', 'K1tmanTestOnlyNotARealToken0000000000'].join('_')
      const leaked = `deploy refused ${workspaceValue} and ${token}`
      const resource = `${id}-resource`

      const buildOutput = journalSuccess({
        status: 'kept',
        resource,
        holder: { runId: admitted.id, reason: 'x'.repeat(5000), sameLoop: true }
      })

      yield* delivered(admitted.id)

      yield* run(
        KitmanDb.use(db =>
          Effect.all([
            db.insert(runJournalDeferreds).values([
              {
                runId: admitted.id,
                name: 'step/deploy',
                exitJson: journalFailure(JournalStepFailed.make({ step: 'deploy', reason: leaked }))
              },
              {
                runId: admitted.id,
                name: 'claim/deploy',
                exitJson: journalSuccess({
                  status: 'kept',
                  resource,
                  holder: { runId: admitted.id, reason: leaked, sameLoop: true }
                })
              },
              { runId: admitted.id, name: 'step/build', exitJson: buildOutput }
            ]),
            db.insert(runJournalActivities).values({
              runId: admitted.id,
              name: 'deploy',
              attempt: 1,
              exitJson: journalFailure(JournalStepFailed.make({ step: 'deploy', reason: leaked }))
            }),
            db.insert(resourceClaims).values({
              workspaceId,
              resource,
              runId: admitted.id,
              keptAt: toDate(wallClockMillis()),
              keptReason: leaked,
              claimedAt: toDate(wallClockMillis())
            })
          ])
        )
      )

      yield* run(redactStoredFailureSummaries({ workspaceId }))

      const stored = yield* run(
        KitmanDb.use(db =>
          Effect.all({
            journal: ProgramRunStore.use(store => store.journal(admitted.id)),
            kept: db
              .select({ reason: resourceClaims.keptReason })
              .from(resourceClaims)
              .where(and(eq(resourceClaims.workspaceId, workspaceId), eq(resourceClaims.resource, resource)))
          })
        )
      )

      const text = encodeUnknownJsonStringSync(stored)

      expect(text).not.toContain(workspaceValue)
      expect(text).not.toContain(token)
      expect(stored.journal.deferreds['step/deploy']).toMatchObject({
        cause: [{ error: { step: 'deploy', reason: expect.stringContaining('[Secret WORKSPACE_ONLY]') } }]
      })
      expect(stored.journal.deferreds['claim/deploy']).toMatchObject({
        value: { holder: { reason: expect.stringContaining('[Secret WORKSPACE_ONLY]') } }
      })
      expect(stored.kept[0]?.reason).toContain('[Secret WORKSPACE_ONLY]')
      expect(stored.journal.activities['deploy/1']).toMatchObject({
        cause: [{ error: { step: 'deploy', reason: expect.stringContaining('[Secret WORKSPACE_ONLY]') } }]
      })
      expect(stored.journal.deferreds['step/build']).toEqual(buildOutput)
    })
  )

  const unansweredLead = "Nobody answers in full auto, and the agent's Question has no answer to take: "

  const endsOnUnansweredQuestion = (prompt: string) =>
    Effect.gen(function* () {
      const admitted = yield* run(admit(workspaceLoop))

      yield* delivered(admitted.id)

      const delivery = (value: 'auto' | 'gated') =>
        run(
          KitmanDb.use(db =>
            db
              .insert(teamDeliverySettings)
              .values({ teamId, workspaceId, delivery: value })
              .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { delivery: value } })
          )
        )

      yield* run(
        KitmanDb.use(db =>
          db
            .update(runs)
            .set({
              triggerJson: {
                event: 'schedule.fired',
                eventId: createId(),
                occurredAt: toIso(wallClockMillis()),
                metadata: { requestedByUserId: ownerId }
              }
            })
            .where(eq(runs.id, admitted.id))
        )
      )

      const claimed = yield* run(claimRun(admitted.id))

      expect(claimed?.runId).toBe(admitted.id)

      if (claimed === undefined) return

      const { stepAttemptId } = yield* run(
        ProgramRunStore.use(store =>
          store.startAgentStep(leaseOf(claimed), {
            step: 'ask',
            deferredName: 'agent_work/ask',
            role: 'writer',
            agentId: 'writer',
            prompt: 'Ask',
            outputSchema: { type: 'object' }
          })
        )
      )

      const step = yield* run(
        ProgramRunStore.use(store =>
          store.claimAgentStep({
            workspaceId,
            pool: 'io',
            teamIds: [teamId],
            runnerId,
            runnerReplicaId: `${runnerId}-replica`,
            capacitySlot: 'slot-ask',
            idempotencyKey: createId(),
            harnesses: ['pi'],
            defaultHarness: 'pi',
            sandboxBackends: ['host'],
            readsProfiles: true
          })
        )
      )

      expect(step?.attempt.id).toBe(stepAttemptId)

      if (step?.unit.leaseId === undefined || step.unit.leaseId === null || step.unit.fencingToken === null) return

      const credential = mintStepCredential(stepCredentialSecret, {
        stepAttemptId,
        leaseId: step.unit.leaseId,
        fencingToken: step.unit.fencingToken
      })

      yield* delivery('auto')

      yield* run(
        RunService.use(
          service =>
            service.askFromStep?.({
              attemptId: stepAttemptId,
              credential,
              secret: stepCredentialSecret,
              prompt,
              informationOnly: true,
              recommendationReason: 'Only a person knows which account owns it.'
            }) ?? Effect.void
        )
      ).pipe(Effect.ensuring(delivery('gated')))

      const stored = yield* run(
        KitmanDb.use(db =>
          Effect.all({
            attempt: db
              .select({ status: stepAttempts.status, failureSummary: stepAttempts.failureSummary })
              .from(stepAttempts)
              .where(eq(stepAttempts.id, stepAttemptId)),
            journal: ProgramRunStore.use(store => store.journal(admitted.id))
          })
        )
      )

      expect(encodeUnknownJsonStringSync(stored)).not.toContain(workspaceValue.slice(0, 16))
      expect(stored.attempt[0]).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/^Nobody answers in full auto.*\[Secret /su)
      })
    })

  it.live("ends an unattended full-auto Step whose Question nobody can answer, without the Run's Secret values", () =>
    endsOnUnansweredQuestion(`Which account owns ${workspaceValue}?`)
  )

  it.live('ends that Step without the part of a Secret value left where its reason is clipped to fit', () =>
    // The value starts 16 characters before the 4000 a failure summary holds.
    endsOnUnansweredQuestion(`${'x'.repeat(4000 - unansweredLead.length - 16)}${workspaceValue}`)
  )

  it.live("rewrites a parent's copies of a failure reason that hold a Secret only a Run below it was given", () =>
    Effect.gen(function* () {
      const parent = yield* run(admit(workspaceLoop))
      const child = yield* run(admit(workspaceLoop))
      const grandchild = yield* run(admit(workspaceLoop))
      const leaked = `review refused ${workspaceValue}`
      const resource = `${id}-descendant-resource`

      yield* delivered(grandchild.id)

      yield* run(
        KitmanDb.use(db =>
          Effect.all([
            db
              .update(runs)
              .set({ parentRunId: parent.id, parentDeferredName: 'call/review' })
              .where(eq(runs.id, child.id)),
            db
              .update(runs)
              .set({ parentRunId: child.id, parentDeferredName: 'call/check' })
              .where(eq(runs.id, grandchild.id)),
            db
              .update(runs)
              .set({ failureSummary: `Child Run review failed: ${leaked}` })
              .where(eq(runs.id, parent.id)),
            db.insert(runJournalDeferreds).values([
              {
                runId: parent.id,
                name: 'call/review',
                exitJson: journalFailure(JournalChildFailed.make({ step: 'review', loop: 'review', reason: leaked }))
              },
              {
                runId: parent.id,
                name: 'claim/review',
                exitJson: journalSuccess({
                  status: 'kept',
                  resource,
                  holder: { runId: parent.id, reason: leaked, sameLoop: true }
                })
              }
            ]),
            db.insert(resourceClaims).values({
              workspaceId,
              resource,
              runId: parent.id,
              keptAt: toDate(wallClockMillis()),
              keptReason: leaked,
              claimedAt: toDate(wallClockMillis())
            })
          ])
        )
      )

      yield* run(redactStoredFailureSummaries({ workspaceId }))

      const stored = yield* run(
        KitmanDb.use(db =>
          Effect.all({
            run: db.select({ failureSummary: runs.failureSummary }).from(runs).where(eq(runs.id, parent.id)),
            journal: ProgramRunStore.use(store => store.journal(parent.id)),
            kept: db
              .select({ reason: resourceClaims.keptReason })
              .from(resourceClaims)
              .where(and(eq(resourceClaims.workspaceId, workspaceId), eq(resourceClaims.resource, resource)))
          })
        )
      )

      expect(encodeUnknownJsonStringSync(stored)).not.toContain(workspaceValue)
      expect(stored.run[0]?.failureSummary).toBe('Child Run review failed: review refused [Secret WORKSPACE_ONLY]')
      expect(stored.journal.deferreds['call/review']).toMatchObject({
        cause: [{ error: { reason: 'review refused [Secret WORKSPACE_ONLY]' } }]
      })
      expect(stored.journal.deferreds['claim/review']).toMatchObject({
        value: { holder: { reason: 'review refused [Secret WORKSPACE_ONLY]' } }
      })
      expect(stored.kept[0]?.reason).toBe('review refused [Secret WORKSPACE_ONLY]')
    })
  )

  it.live("holds a program's lease to be live only until it expires", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit(workspaceLoop))
      const claimed = yield* run(claimRun(admitted.id))

      if (claimed === undefined) return expect.unreachable('the Run was not claimed')
      const lease = leaseOf(claimed)

      expect(yield* run(ProgramRunStore.use(store => store.liveLease(lease)))).toEqual({ runId: admitted.id })

      yield* run(
        KitmanDb.use(db =>
          db
            .update(workUnits)
            .set({ leaseExpiresAt: toDate(wallClockMillis() - 1_000) })
            .where(eq(workUnits.id, claimed.id))
        )
      )

      expect(yield* refusal(ProgramRunStore.use(store => store.liveLease(lease)))).toMatchObject({
        code: 'stale_lease'
      })
    })
  )

  it.live('delivers the Secrets a Kit may read only where they have a value, leaving the rest out', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit(workspaceLoop))

      const opened = yield* run(
        SecretStore.use(store =>
          store.deliver({
            runId: admitted.id,
            names: [],
            ifSet: ['WORKSPACE_ONLY', 'UNSET'],
            runnerId,
            recipient: 'research'
          })
        )
      )

      expect(Object.fromEntries([...opened].map(([name, value]) => [name, Redacted.value(value)]))).toEqual({
        WORKSPACE_ONLY: workspaceValue
      })
    })
  )

  it.live("gives a Team Kit's Loop the Workspace's value of a Secret its Kits' MCP servers read", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit(teamLoop))

      const opened = yield* run(
        SecretStore.use(store =>
          store.deliver({
            runId: admitted.id,
            names: ['SHARED'],
            ifSet: ['WORKSPACE_ONLY'],
            runnerId,
            recipient: 'research'
          })
        )
      )

      expect(Object.fromEntries([...opened].map(([name, value]) => [name, Redacted.value(value)]))).toEqual({
        SHARED: teamValue,
        WORKSPACE_ONLY: workspaceValue
      })
    })
  )

  it.live('says whose each Secret delivered to a Step is, where its reference may go, and which value it is', () =>
    Effect.gen(function* () {
      yield* run(
        SecretStore.use(store =>
          store.set({
            workspaceId,
            teamId,
            name: 'HOSTED',
            value: Redacted.make(teamValue),
            hosts: ['api.example.com', 'api.example.com', '*.example.net'],
            actor: owner
          })
        )
      )
      const admitted = yield* run(admit(teamLoop))

      const delivered = yield* run(
        SecretStore.use(store =>
          store.deliverToStep({
            runId: admitted.id,
            names: ['SHARED'],
            ifSet: ['HOSTED', 'WORKSPACE_ONLY', 'UNSET'],
            runnerId,
            recipient: 'write'
          })
        )
      )

      expect([...delivered.values.keys()].sort()).toEqual(['HOSTED', 'SHARED', 'WORKSPACE_ONLY'])
      expect(Object.fromEntries(delivered.destinations)).toEqual({
        SHARED: { scope: 'team', hosts: [], version: expect.stringMatching(/^[0-9a-f]{64}$/) },
        HOSTED: { scope: 'team', hosts: ['api.example.com', '*.example.net'], version: expect.any(String) },
        WORKSPACE_ONLY: { scope: 'workspace', hosts: [], version: expect.any(String) }
      })
    })
  )

  it.live("keeps a Secret's hosts when it is set again without them, and replaces them when given", () =>
    Effect.gen(function* () {
      const set = (hosts?: readonly string[]) =>
        run(
          SecretStore.use(store =>
            store.set({
              workspaceId,
              teamId,
              name: 'ROTATED',
              value: Redacted.make('rotated-value'),
              ...(hosts === undefined ? undefined : { hosts }),
              actor: owner
            })
          )
        )

      expect((yield* set(['api.example.com'])).hosts).toEqual(['api.example.com'])
      expect((yield* set()).hosts).toEqual(['api.example.com'])
      expect((yield* set([])).hosts).toEqual([])
    })
  )

  it.live('revokes the value a Step holds once it is replaced or deleted, whatever else the Run was given since', () =>
    Effect.gen(function* () {
      const set = (value: string) =>
        run(
          SecretStore.use(store =>
            store.set({
              workspaceId,
              teamId,
              name: 'REVOCABLE',
              value: Redacted.make(value),
              hosts: ['api.example.com'],
              actor: owner
            })
          )
        )

      yield* set('first-value')
      const admitted = yield* run(admit(teamLoop))

      const deliver = (recipient: string) =>
        run(
          SecretStore.use(store =>
            store.deliverToStep({ runId: admitted.id, names: [], ifSet: ['REVOCABLE'], runnerId, recipient })
          )
        ).pipe(Effect.map(delivered => delivered.destinations.get('REVOCABLE')?.version ?? ''))

      const revoked = (version: string) =>
        run(SecretStore.use(store => store.revoked({ runId: admitted.id, held: [{ name: 'REVOCABLE', version }] })))

      const first = yield* deliver('a')

      expect(yield* revoked(first)).toEqual([])

      yield* set('second-value')
      expect(yield* revoked(first)).toEqual(['REVOCABLE'])

      // Another Step of the same Run takes the new value; the first Step's stays revoked.
      const second = yield* deliver('b')

      expect(second).not.toBe(first)
      expect(yield* revoked(first)).toEqual(['REVOCABLE'])
      expect(yield* revoked(second)).toEqual([])

      yield* run(SecretStore.use(store => store.remove({ workspaceId, teamId, name: 'REVOCABLE', actor: owner })))
      expect(yield* revoked(second)).toEqual(['REVOCABLE'])
    })
  )

  it.live('delivers no Secrets to a Run that reads none', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit(workspaceLoop))

      expect(yield* delivered(admitted.id, [])).toEqual({})
    })
  )
})

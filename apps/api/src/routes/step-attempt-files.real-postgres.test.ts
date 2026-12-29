import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId, mintStepCredential } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  auditEvents,
  members,
  organizations,
  repoBindings,
  runFiles,
  runners,
  runs,
  runVerifications,
  stepAttempts,
  teams,
  verificationEvidence,
  workUnits
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { and, eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from '../app'
import { BetterAuthService } from '../auth/auth'
import { AppConfig, AppConfigLive } from '../infra/config'
import { AppLayer } from '../layer'
import { stepCredentialSecret } from '../services/runner.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `step-files-${createId()}`

const apiUrl = 'http://localhost:3000'

const storageHost = 'storage.kitman.test'

const runtime = ManagedRuntime.make(
  Layer.mergeAll(AppLayer, AppConfigLive, BunServices.layer).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: apiUrl,
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`,
          KITMAN_ASSET_S3_ENDPOINT: `https://${storageHost}`,
          KITMAN_ASSET_S3_BUCKET: 'kitman',
          KITMAN_ASSET_S3_ACCESS_KEY_ID: 'access-key',
          KITMAN_ASSET_S3_SECRET_ACCESS_KEY: 'secret-key'
        })
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

const app = Effect.runSync(
  Effect.cached(
    inApp(
      Effect.gen(function* () {
        const { auth } = yield* BetterAuthService

        return yield* createApp({ context: yield* Effect.context<never>(), config: yield* AppConfig, auth })
      })
    )
  )
)

/** Every object key Kitman chose here; no response names one outside a presigned URL, whose path is the key. */
const objectKeys: string[] = []

const call = (
  path: string,
  init: { readonly headers: { readonly [name: string]: string }; readonly body?: JsonValue }
) =>
  Effect.gen(function* () {
    const handled = yield* app

    const response = yield* Effect.promise(() =>
      handled.handle(
        new Request(new URL(path, apiUrl), {
          method: init.body === undefined ? 'GET' : 'POST',
          headers: { 'content-type': 'application/json', ...init.headers },
          ...(init.body === undefined ? undefined : { body: encodeJsonStringSync(init.body) })
        })
      )
    )

    const text = yield* Effect.promise(() => response.text())

    const outsideUrls = text.replace(/"url":"[^"]*"/gu, '"url":""')

    for (const key of [...objectKeys, ...(yield* keysKept)]) expect(outsideUrls).not.toContain(key)

    return { status: response.status, text }
  })

const json = <A>(text: string): A =>
  // SAFETY: each caller names the shape its route's response schema declares.
  JSON.parse(text) as A

const signUp = (name: string) =>
  inApp(
    Effect.gen(function* () {
      const { auth } = yield* BetterAuthService

      const signedUp = yield* Effect.promise(() =>
        auth.api.signUpEmail({
          body: { email: `${name}-${createId()}@example.test`, password: 'correct-horse-battery', name },
          returnHeaders: true
        })
      )

      const cookie = signedUp.headers
        .getSetCookie()
        .map(value => value.split(';')[0])
        .join('; ')

      return { userId: signedUp.response.user.id, cookie }
    })
  )

/** The keys of every file Kitman holds for this file's Workspaces. */
const keysKept = inApp(
  Effect.map(
    Effect.flatMap(KitmanDb, db =>
      db.select({ key: runFiles.objectKey, workspaceId: runFiles.workspaceId }).from(runFiles)
    ),
    rows => rows.filter(row => row.workspaceId.startsWith(id)).map(row => row.key)
  )
)

/** RunFile fields as the SDK's `RunFile` writes them into an Output schema. */
const runFileSchema = {
  type: 'object',
  properties: { runFile: { type: 'string' } },
  required: ['runFile'],
  additionalProperties: true
}

/**
 * A Workspace with its owner, a Runner, and a Run whose agent Step `build` holds a live lease, with the agent's
 * credential for it and one available file the Run already keeps.
 */
const seedWorkspace = (label: string) =>
  Effect.gen(function* () {
    const workspaceId = `${id}-${label}`
    const teamId = `${workspaceId}-team`
    const runId = `${workspaceId}-run`
    const runnerId = `${workspaceId}-runner`
    const attemptId = `${workspaceId}-attempt`
    const keptId = createId()
    const lease = { leaseId: `${attemptId}-lease`, fencingToken: '1' }
    const now = toDate(wallClockMillis())
    const owner = yield* signUp(`owner-${label}-${createId().slice(-8)}`)

    yield* inApp(
      Effect.gen(function* () {
        const db = yield* KitmanDb

        yield* db
          .insert(organizations)
          .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
        yield* db
          .insert(members)
          .values({ id: createId(), organizationId: workspaceId, userId: owner.userId, role: 'owner', createdAt: now })
        yield* db.insert(teams).values({
          id: teamId,
          organizationId: workspaceId,
          name: teamId,
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(agentHosts).values({
          id: `${runnerId}-host`,
          name: 'host',
          userId: owner.userId,
          publicKey: '{}',
          status: 'active',
          activatedAt: now,
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(agents).values({
          id: `${runnerId}-identity`,
          name: 'runner',
          userId: owner.userId,
          hostId: `${runnerId}-host`,
          status: 'active',
          mode: 'autonomous',
          publicKey: '{}',
          metadata: '{}',
          activatedAt: now,
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(runners).values({
          id: runnerId,
          workspaceId,
          agentIdentityId: `${runnerId}-identity`,
          scopeKind: 'workspace',
          teamAccessMode: 'all',
          name: 'Shared runner',
          status: 'active',
          capabilitiesJson: {
            harnesses: [],
            configWriters: [],
            sandboxBackends: ['host'],
            deliveryTools: [],
            bun: { available: true },
            secretProviderTypes: [],
            resourceLimits: { ioConcurrency: 1, computeConcurrency: 1, maxRunSeconds: 3_600 }
          },
          lastHeartbeatAt: now,
          credentialProvisionedAt: now,
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(runs).values({
          id: runId,
          workspaceId,
          teamId,
          loopId: 'step-files',
          // SAFETY: the routes read neither the Run's trigger nor its state.
          triggerJson: { event: 'manual.requested', eventId: `${runId}-event`, occurredAt: now.toISOString() } as never,
          // SAFETY: as above.
          stateJson: { stepStates: [], resultMetadata: {} } as never,
          resourceVersion: 1,
          claimable: false
        })
        yield* db.insert(stepAttempts).values({
          id: attemptId,
          workspaceId,
          teamId,
          runId,
          stepKey: 'build',
          sequence: 1,
          required: true,
          attempt: 1,
          // SAFETY: a program Step's attempt; nothing here reads its manifest.
          inputManifestJson: {} as never,
          // SAFETY: nor its execution.
          executionJson: {} as never,
          status: 'waiting',
          deferredName: 'step/build',
          // A write checkout keeps an accepted Output until its push, so accepting settles nothing here.
          checkout: 'write',
          briefJson: {
            stepAttemptId: attemptId,
            harness: 'pi',
            prompt: 'Build it.',
            outputSchema: {
              type: 'object',
              properties: { screenshot: runFileSchema },
              required: ['screenshot'],
              additionalProperties: true
            }
          },
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(workUnits).values({
          id: attemptId,
          workspaceId,
          teamId,
          runId,
          kind: 'agent_step',
          leaseOwnerId: runnerId,
          leaseExpiresAt: toDate(wallClockMillis() + 60_000),
          ...lease,
          createdAt: now,
          updatedAt: now
        })

        const objectKey = `workspaces/${workspaceId}/runs/${runId}/files/${keptId}`
        objectKeys.push(objectKey)

        yield* db.insert(runFiles).values({
          id: keptId,
          workspaceId,
          teamId,
          runId,
          step: 'build',
          madeBy: 'program',
          purpose: 'evidence',
          name: 'kept.png',
          contentType: 'image/png',
          kind: 'image',
          byteSize: 11,
          sha256: 'a'.repeat(64),
          status: 'available',
          objectKey,
          slotExpiresAt: now
        })
      })
    )

    const credential = mintStepCredential(yield* inApp(stepCredentialSecret), { stepAttemptId: attemptId, ...lease })

    return { workspaceId, runId, attemptId, keptId, headers: { 'x-kitman-step-credential': credential } }
  })

const seeded = Effect.runSync(Effect.cached(Effect.all([seedWorkspace('a'), seedWorkspace('b')])))

const screenshot = (name: string) => ({
  name,
  caption: 'The page after the fix',
  contentType: 'image/png',
  byteSize: 9,
  sha256: 'b'.repeat(64)
})

const filesOf = (runId: string) =>
  inApp(Effect.flatMap(KitmanDb, db => db.select().from(runFiles).where(eq(runFiles.runId, runId))))

const leaseOf = (attemptId: string, set: Partial<typeof workUnits.$inferInsert>) =>
  inApp(Effect.flatMap(KitmanDb, db => db.update(workUnits).set(set).where(eq(workUnits.id, attemptId))))

afterAll(() => runtime.dispose())

beforeAll(() => Effect.runPromise(Effect.all([app, seeded], { discard: true })))

contract('Run Files from a Step’s agent', () => {
  it.live(
    "takes a slot on the credential's own Run as the agent's, and refuses the credential on another attempt",
    () =>
      Effect.gen(function* () {
        const [a, b] = yield* seeded

        const slotted = yield* call(`/v1/step-attempts/${a.attemptId}/files`, {
          headers: a.headers,
          body: screenshot('after.png')
        })

        expect(slotted.status).toBe(200)
        expect(json<{ upload?: { kind: string } }>(slotted.text).upload?.kind).toBe('single')
        expect(
          (yield* filesOf(a.runId))
            .filter(file => file.name === 'after.png')
            .map(file => ({ madeBy: file.madeBy, stepAttemptId: file.stepAttemptId, step: file.step }))
        ).toEqual([{ madeBy: 'agent', stepAttemptId: a.attemptId, step: 'build' }])

        const crossed = yield* call(`/v1/step-attempts/${b.attemptId}/files`, {
          headers: a.headers,
          body: screenshot('crossed.png')
        })

        expect(crossed.status).toBe(403)
        expect(crossed.text).not.toContain(b.workspaceId)
        expect((yield* filesOf(b.runId)).map(file => file.name)).toEqual(['kept.png'])
      }),
    30_000
  )

  it.live('answers a file Kitman will not keep with its reason', () =>
    Effect.gen(function* () {
      const [a] = yield* seeded

      const refused = yield* call(`/v1/step-attempts/${a.attemptId}/files`, {
        headers: a.headers,
        body: { ...screenshot('data.json'), contentType: 'application/json' }
      })

      expect(refused.status).toBe(422)
      expect(json<{ error: { code: string } }>(refused.text).error.code).toBe('run_file_type')
    })
  )

  it.live('refuses slot and complete once the lease is fenced or has expired', () =>
    Effect.gen(function* () {
      const [, b] = yield* seeded

      const slotted = yield* call(`/v1/step-attempts/${b.attemptId}/files`, {
        headers: b.headers,
        body: screenshot('before-fence.png')
      })

      const fileId = json<{ file: { id: string } }>(slotted.text).file.id

      const complete = () =>
        call(`/v1/step-attempts/${b.attemptId}/files/${fileId}/complete`, { headers: b.headers, body: {} })

      const slot = () =>
        call(`/v1/step-attempts/${b.attemptId}/files`, { headers: b.headers, body: screenshot('late.png') })

      yield* leaseOf(b.attemptId, { leaseExpiresAt: toDate(wallClockMillis() - 1_000) })

      expect((yield* slot()).status).toBe(409)
      expect((yield* complete()).status).toBe(409)

      yield* leaseOf(b.attemptId, { leaseExpiresAt: toDate(wallClockMillis() + 60_000), fencingToken: '2' })

      expect((yield* slot()).status).toBe(403)
      expect((yield* complete()).status).toBe(403)
      expect((yield* filesOf(b.runId)).find(file => file.id === fileId)?.status).toBe('uploading')
    })
  )

  it.live("refuses an Output citing another Run's file, naming the field, and takes one citing its own", () =>
    Effect.gen(function* () {
      const [a, b] = yield* seeded

      const submit = (runFile: string) =>
        call(`/v1/step-attempts/${a.attemptId}/output`, {
          headers: a.headers,
          body: { output: { screenshot: { runFile } } }
        })

      expect(json<{ status: string; message: string }>((yield* submit(b.keptId)).text)).toMatchObject({
        status: 'rejected',
        message: `/screenshot: ${b.keptId} is not a file of this Run`
      })
      expect(json<{ status: string }>((yield* submit(a.keptId)).text)).toEqual({ status: 'accepted' })
    })
  )
})

type Seeded = Effect.Success<ReturnType<typeof seedWorkspace>>

const branch = 'kitman/feature'

const repoBindingOf = (workspaceId: string) => `${workspaceId}-repo`

/** A Run in `of`'s Workspace, such as its Run's parent, working on `branch` of the Workspace's repository. */
const seedRun = (of: Seeded, name: string, onBranch: string, parentRunId?: string, continuesRunId?: string) =>
  inApp(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const runId = `${of.workspaceId}-${name}`

      yield* db
        .insert(repoBindings)
        .values({
          id: repoBindingOf(of.workspaceId),
          workspaceId: of.workspaceId,
          teamId: `${of.workspaceId}-team`,
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: of.workspaceId,
          name: 'platform',
          defaultTargetBranch: 'main'
        })
        .onConflictDoNothing()
      yield* db.insert(runs).values({
        id: runId,
        workspaceId: of.workspaceId,
        teamId: `${of.workspaceId}-team`,
        loopId: 'build',
        // SAFETY: the routes read neither the Run's trigger nor its state.
        triggerJson: { event: 'manual.requested', eventId: `${runId}-event`, occurredAt: '' } as never,
        // SAFETY: as above.
        stateJson: { stepStates: [], resultMetadata: {} } as never,
        resourceVersion: 1,
        claimable: false,
        repoBindingId: repoBindingOf(of.workspaceId),
        branch: onBranch,
        ...(continuesRunId === undefined ? undefined : { continuesRunId }),
        ...(parentRunId === undefined ? undefined : { parentRunId, parentDeferredName: `call/${name}` })
      })

      return runId
    })
  )

const testCheck = { name: 'test', command: 'bun run test' }

const targetCheck = { ...testCheck, readsTarget: true }

/** A completed verify of `runId` at `tree`, `minute` minutes into the hour; a measurement runs no check. */
const seedVerify = (
  of: Seeded,
  runId: string,
  tree: string,
  minute: number,
  checks: (typeof runVerifications.$inferInsert)['checksJson'] = [testCheck]
) =>
  inApp(
    Effect.gen(function* () {
      const id = createId()

      yield* (yield* KitmanDb).insert(runVerifications).values({
        id,
        workspaceId: of.workspaceId,
        teamId: `${of.workspaceId}-team`,
        runId,
        repoBindingId: repoBindingOf(of.workspaceId),
        step: `verify:${minute}`,
        deferredName: `verify/${id}`,
        revision: 'abc123',
        checksJson: checks,
        status: 'completed',
        treeFingerprint: tree,
        completedAt: toDate(Date.UTC(2099, 0, 1, 0, minute))
      })

      return id
    })
  )

const seedEvidence = (
  of: Seeded,
  verificationId: string,
  treeFingerprint: string,
  set: Partial<typeof verificationEvidence.$inferInsert> = {}
) =>
  inApp(
    Effect.gen(function* () {
      const id = createId()

      yield* (yield* KitmanDb).insert(verificationEvidence).values({
        id,
        workspaceId: of.workspaceId,
        teamId: `${of.workspaceId}-team`,
        repoBindingId: repoBindingOf(of.workspaceId),
        treeFingerprint,
        revision: 'abc123',
        ...testCheck,
        status: 'failed',
        exitCode: 1,
        durationMs: 12,
        outputTail: '',
        verificationId,
        ...set
      })

      return id
    })
  )

/** A completed verify of `runId` whose `test` check failed at `tree`, with its log kept as a Run File. */
const seedFailedCheck = (of: Seeded, runId: string, tree: string) =>
  inApp(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const verificationId = createId()
      const evidenceId = createId()
      const fileId = createId()
      const now = toDate(wallClockMillis())
      const objectKey = `workspaces/${of.workspaceId}/runs/${runId}/files/${fileId}`
      const teamId = `${of.workspaceId}-team`
      objectKeys.push(objectKey)

      yield* db.insert(runVerifications).values({
        id: verificationId,
        workspaceId: of.workspaceId,
        teamId,
        runId,
        repoBindingId: repoBindingOf(of.workspaceId),
        step: 'verify:1',
        deferredName: `verify/${verificationId}`,
        revision: 'abc123',
        checksJson: [testCheck],
        status: 'completed',
        treeFingerprint: tree,
        completedAt: now
      })
      yield* db.insert(runFiles).values({
        id: fileId,
        workspaceId: of.workspaceId,
        teamId,
        runId,
        step: 'verify:1',
        verificationId,
        madeBy: 'check',
        purpose: 'evidence',
        name: 'test.log',
        contentType: 'text/x-log',
        kind: 'text',
        byteSize: 4_096,
        sha256: 'c'.repeat(64),
        status: 'available',
        objectKey,
        slotExpiresAt: now
      })
      yield* db.insert(verificationEvidence).values({
        id: evidenceId,
        workspaceId: of.workspaceId,
        teamId,
        repoBindingId: repoBindingOf(of.workspaceId),
        treeFingerprint: tree,
        revision: 'abc123',
        name: 'test',
        command: 'bun run test',
        status: 'failed',
        exitCode: 1,
        durationMs: 12,
        outputTail: 'error: script "test:suites" exited with code 1',
        verificationId,
        fileIds: [fileId],
        testsJson: {
          reports: 1,
          passed: 0,
          failed: 1,
          skipped: 0,
          skippedTests: [],
          ranDigests: [],
          failedTests: ['sum.test.ts > adds']
        }
      })

      return { evidenceId, fileId, runId }
    })
  )

const onBranch = (of: Seeded, set: Partial<typeof runs.$inferInsert> = {}) =>
  inApp(
    Effect.flatMap(KitmanDb, db =>
      db
        .update(runs)
        .set({
          repoBindingId: repoBindingOf(of.workspaceId),
          branch,
          ...set
        })
        .where(eq(runs.id, of.runId))
    )
  )

const onBranchUnder = (of: Seeded, parentRunId: string) =>
  onBranch(of, { parentRunId, parentDeferredName: 'call/rebuild:1' })

const listedChecks = (of: Seeded) =>
  Effect.map(
    call(`/v1/step-attempts/${of.attemptId}/checks`, { headers: of.headers }),
    listed => json<ListedChecks>(listed.text).checks
  )

type ListedChecks = { readonly checks: readonly { readonly evidenceId: string; readonly step: string }[] }

contract('Failed checks to a Step’s agent', () => {
  it.live(
    'gives a rebuild’s agent the full output of the check its parent Run failed, on its step credential alone',
    () =>
      Effect.gen(function* () {
        const of = yield* seedWorkspace('checks')
        const parent = yield* seedRun(of, 'parent', branch)
        const failed = yield* seedFailedCheck(of, parent, 'tree-c14fff45')
        yield* onBranchUnder(of, parent)

        const listed = yield* call(`/v1/step-attempts/${of.attemptId}/checks`, { headers: of.headers })

        expect(json<ListedChecks>(listed.text).checks).toEqual([
          {
            evidenceId: failed.evidenceId,
            step: 'verify:1',
            name: 'test',
            command: 'bun run test',
            preExisting: false,
            tree: 'tree-c14fff45',
            revision: 'abc123',
            failedTests: ['sum.test.ts > adds']
          }
        ])

        const read = yield* call(`/v1/step-attempts/${of.attemptId}/checks/${failed.evidenceId}/output`, {
          headers: of.headers
        })

        const output = json<{ outputTail: string; log: { url: string; byteSize: number } }>(read.text)

        expect(output.outputTail).toBe('error: script "test:suites" exited with code 1')
        expect(output.log.byteSize).toBe(4_096)
        expect(new URL(output.log.url).host).toBe(storageHost)
        expect(
          yield* inApp(
            Effect.flatMap(KitmanDb, db =>
              db
                .select({ actorType: auditEvents.actorType, metadata: auditEvents.metadataJson })
                .from(auditEvents)
                .where(and(eq(auditEvents.entityId, parent), eq(auditEvents.action, 'run_file_urls_issued')))
            )
          )
        ).toEqual([
          {
            actorType: 'agent',
            metadata: expect.objectContaining({ fileIds: [failed.fileId], stepAttemptId: of.attemptId })
          }
        ])
      }),
    30_000
  )

  it.live(
    'shows neither another branch’s checks nor another Workspace’s, and refuses a credential that is not the attempt’s',
    () =>
      Effect.gen(function* () {
        const of = yield* seedWorkspace('scoped')
        const other = yield* seedWorkspace('foreign')
        const parent = yield* seedRun(of, 'parent', branch)
        yield* onBranchUnder(of, parent)
        const sibling = yield* seedFailedCheck(of, yield* seedRun(of, 'sibling', 'kitman/other', parent), 'tree-other')
        const foreign = yield* seedFailedCheck(other, yield* seedRun(other, 'parent', branch), 'tree-foreign')

        const listed = yield* call(`/v1/step-attempts/${of.attemptId}/checks`, { headers: of.headers })

        expect(json<ListedChecks>(listed.text).checks).toEqual([])

        for (const hidden of [sibling, foreign])
          expect(
            (yield* call(`/v1/step-attempts/${of.attemptId}/checks/${hidden.evidenceId}/output`, {
              headers: of.headers
            })).status
          ).toBe(404)

        expect((yield* call(`/v1/step-attempts/${other.attemptId}/checks`, { headers: of.headers })).status).toBe(403)
        yield* leaseOf(of.attemptId, { fencingToken: '2' })
        expect((yield* call(`/v1/step-attempts/${of.attemptId}/checks`, { headers: of.headers })).status).toBe(403)
      }),
    30_000
  )

  it.live(
    'lists the failures of the Runs whose ChangeRequest it continues, though nothing called it',
    () =>
      Effect.gen(function* () {
        const of = yield* seedWorkspace('continues')
        const caller = yield* seedRun(of, 'caller', 'kitman/caller')
        const opener = yield* seedRun(of, 'opener', branch, caller)
        const rebuild = yield* seedRun(of, 'rebuild', branch, opener)
        const earlier = yield* seedRun(of, 'earlier', branch, undefined, opener)
        const elsewhere = yield* seedRun(of, 'elsewhere', 'kitman/other', undefined, opener)

        const seen = [
          yield* seedFailedCheck(of, opener, 'tree-opener'),
          yield* seedFailedCheck(of, rebuild, 'tree-rebuild'),
          yield* seedFailedCheck(of, earlier, 'tree-earlier')
        ]

        yield* seedFailedCheck(of, elsewhere, 'tree-elsewhere')
        yield* seedFailedCheck(of, yield* seedRun(of, 'unrelated', branch), 'tree-unrelated')
        yield* onBranch(of, { continuesRunId: opener })

        expect((yield* listedChecks(of)).map(check => check.evidenceId).sort()).toEqual(
          seen.map(check => check.evidenceId).sort()
        )
      }),
    30_000
  )

  it.live(
    'lists a failure at its newest verify when its tree recurs, and past the verifies and measurements after it',
    () =>
      Effect.gen(function* () {
        const of = yield* seedWorkspace('recurs')
        yield* onBranchUnder(of, yield* seedRun(of, 'parent', branch))
        const first = yield* seedFailedCheck(of, of.runId, 'tree-a')
        const second = yield* seedFailedCheck(of, of.runId, 'tree-b')

        yield* seedVerify(of, of.runId, 'tree-b', 1)
        yield* seedVerify(of, of.runId, 'tree-a', 2)

        for (let minute = 3; minute < 63; minute += 1)
          yield* seedVerify(of, of.runId, 'tree-a', minute, minute % 2 === 0 ? [] : [{ ...testCheck, name: 'lint' }])

        expect((yield* listedChecks(of)).map(check => [check.evidenceId, check.step])).toEqual([
          [first.evidenceId, 'verify:2'],
          [second.evidenceId, 'verify:1']
        ])
      }),
    30_000
  )

  it.live(
    'lists the 50 newest failures, whatever passed after them',
    () =>
      Effect.gen(function* () {
        const of = yield* seedWorkspace('limited')
        yield* onBranchUnder(of, yield* seedRun(of, 'parent', branch))
        const failed: string[] = []

        for (let minute = 0; minute < 51; minute += 1) {
          const verified = yield* seedVerify(of, of.runId, `tree-${minute}`, minute)
          failed.unshift(yield* seedEvidence(of, verified, `tree-${minute}`))
        }

        for (let minute = 51; minute < 111; minute += 1) {
          const verified = yield* seedVerify(of, of.runId, `tree-${minute}`, minute)
          yield* seedEvidence(of, verified, `tree-${minute}`, { status: 'passed', exitCode: 0 })
        }

        expect((yield* listedChecks(of)).map(check => check.evidenceId)).toEqual(failed.slice(0, 50))
      }),
    60_000
  )

  it.live(
    'lists a failure once when a later verify of its tree ran only one of the checks that failed',
    () =>
      Effect.gen(function* () {
        const of = yield* seedWorkspace('once')
        yield* onBranchUnder(of, yield* seedRun(of, 'parent', branch))
        const lintCheck = { name: 'lint', command: 'bun run lint' }
        const verified = yield* seedVerify(of, of.runId, 'tree-a', 1, [testCheck, lintCheck])
        const test = yield* seedEvidence(of, verified, 'tree-a')
        const lint = yield* seedEvidence(of, verified, 'tree-a', lintCheck)
        yield* seedVerify(of, of.runId, 'tree-a', 2)

        expect((yield* listedChecks(of)).map(check => [check.evidenceId, check.step])).toEqual([
          [test, 'verify:2'],
          [lint, 'verify:1']
        ])
      }),
    30_000
  )

  const laterVerifies = [
    {
      later: 'ran another command under its name',
      ran: testCheck,
      next: { ...testCheck, command: 'bun run test:all' },
      found: undefined
    },
    {
      later: 'read the target, where it had not',
      ran: testCheck,
      next: targetCheck,
      found: { readsTarget: true, status: 'passed' as const, exitCode: 0 }
    },
    {
      later: 'read the target again, and passed',
      ran: targetCheck,
      next: targetCheck,
      found: { readsTarget: true, status: 'passed' as const, exitCode: 0 }
    },
    { later: 'no longer read the target', ran: targetCheck, next: testCheck, found: undefined }
  ]

  for (const [index, { later, ran, next, found }] of laterVerifies.entries())
    it.live(
      `keeps a failed check listed after a verify of its tree that ${later}`,
      () =>
        Effect.gen(function* () {
          const of = yield* seedWorkspace(`later-${index}`)
          yield* onBranchUnder(of, yield* seedRun(of, 'parent', branch))
          const verified = yield* seedVerify(of, of.runId, 'tree-a', 1, [ran])
          const failed = yield* seedEvidence(of, verified, 'tree-a', { readsTarget: ran === targetCheck })
          const again = yield* seedVerify(of, of.runId, 'tree-a', 2, [next])

          if (found !== undefined) yield* seedEvidence(of, again, 'tree-a', found)

          expect((yield* listedChecks(of)).map(check => [check.evidenceId, check.step])).toEqual([[failed, 'verify:1']])
        }),
      30_000
    )

  it.live(
    'answers with the output’s end alone once the log is gone',
    () =>
      Effect.gen(function* () {
        const of = yield* seedWorkspace('expired')
        const parent = yield* seedRun(of, 'parent', branch)
        const failed = yield* seedFailedCheck(of, parent, 'tree-expired')
        yield* onBranchUnder(of, parent)
        yield* inApp(
          Effect.flatMap(KitmanDb, db =>
            db.update(runFiles).set({ status: 'expired' }).where(eq(runFiles.id, failed.fileId))
          )
        )

        const read = yield* call(`/v1/step-attempts/${of.attemptId}/checks/${failed.evidenceId}/output`, {
          headers: of.headers
        })

        expect(json<{ log?: { url: string } }>(read.text)).toMatchObject({
          outputTail: 'error: script "test:suites" exited with code 1'
        })
        expect(json<{ log?: { url: string } }>(read.text).log).toBeUndefined()
      }),
    30_000
  )
})

/** A Run File of `runId`, available unless `set` says otherwise. */
const seedFile = (of: Seeded, runId: string, set: Partial<typeof runFiles.$inferInsert> = {}) =>
  inApp(
    Effect.gen(function* () {
      const fileId = createId()
      const objectKey = `workspaces/${of.workspaceId}/runs/${runId}/files/${fileId}`
      objectKeys.push(objectKey)

      yield* (yield* KitmanDb).insert(runFiles).values({
        id: fileId,
        workspaceId: of.workspaceId,
        teamId: `${of.workspaceId}-team`,
        runId,
        step: `design:${fileId}`,
        madeBy: 'agent',
        purpose: 'evidence',
        name: 'design.html',
        caption: 'The settings page',
        contentType: 'text/html',
        kind: 'html',
        byteSize: 2_048,
        sha256: 'd'.repeat(64),
        status: 'available',
        objectKey,
        slotExpiresAt: toDate(wallClockMillis()),
        ...set
      })

      return fileId
    })
  )

const setRun = (runId: string, set: Partial<typeof runs.$inferInsert>) =>
  inApp(Effect.flatMap(KitmanDb, db => db.update(runs).set(set).where(eq(runs.id, runId))))

const readFile = (of: Seeded, fileId: string, headers: Seeded['headers'] = of.headers) =>
  call(`/v1/step-attempts/${of.attemptId}/files/${fileId}`, { headers })

type ReadFile = { readonly file: { readonly id: string; readonly runId: string }; readonly url: string }

type Refusal = { readonly error: { readonly code: string; readonly message: string } }

const refusalOf = (read: { readonly status: number; readonly text: string }) => {
  const { code, message } = json<Refusal>(read.text).error

  return { status: read.status, code, message }
}

const expectRead = (of: Seeded, runId: string) =>
  Effect.gen(function* () {
    const fileId = yield* seedFile(of, runId)
    const read = yield* readFile(of, fileId)

    expect(read.status).toBe(200)
    const { file, url } = json<ReadFile>(read.text)

    expect(file).toMatchObject({
      id: fileId,
      runId,
      name: 'design.html',
      caption: 'The settings page',
      contentType: 'text/html',
      byteSize: 2_048
    })
    expect(new URL(url).host).toBe(storageHost)

    return fileId
  })

contract('Run Files to a Step’s agent', () => {
  it.live(
    'gives a Child Run’s agent a file of its parent Run, auditing the Step and the file',
    () =>
      Effect.gen(function* () {
        const of = yield* seedWorkspace('file-parent')
        const parent = yield* seedRun(of, 'parent', branch)
        yield* onBranchUnder(of, parent)

        const fileId = yield* expectRead(of, parent)

        expect(
          yield* inApp(
            Effect.flatMap(KitmanDb, db =>
              db
                .select({
                  actorType: auditEvents.actorType,
                  action: auditEvents.action,
                  metadata: auditEvents.metadataJson
                })
                .from(auditEvents)
                .where(and(eq(auditEvents.entityId, parent), eq(auditEvents.workspaceId, of.workspaceId)))
            )
          )
        ).toEqual([
          {
            actorType: 'agent',
            action: 'run_file_urls_issued',
            metadata: expect.objectContaining({ fileIds: [fileId], stepAttemptId: of.attemptId })
          }
        ])
      }),
    30_000
  )

  it.live(
    'gives a parent Run’s agent a file of its Child Run, and of its own Run',
    () =>
      Effect.gen(function* () {
        const of = yield* seedWorkspace('file-child')

        yield* expectRead(of, yield* seedRun(of, 'child', branch, of.runId))
        yield* expectRead(of, of.runId)
      }),
    30_000
  )

  it.live(
    'gives a Child Run’s agent a file of an earlier Child Run of its parent that has settled, and of that one’s Child Run',
    () =>
      Effect.gen(function* () {
        const of = yield* seedWorkspace('file-sibling')
        const parent = yield* seedRun(of, 'parent', branch, yield* seedRun(of, 'root', branch))
        const sibling = yield* seedRun(of, 'sibling', branch, parent)
        const nephew = yield* seedRun(of, 'nephew', branch, sibling)
        yield* onBranchUnder(of, parent)
        yield* setRun(sibling, { status: 'completed' })

        yield* expectRead(of, sibling)
        yield* expectRead(of, nephew)
      }),
    30_000
  )

  it.live(
    'refuses a file under another root, of a private Team, of a session or of another Workspace as an unknown id',
    () =>
      Effect.gen(function* () {
        const of = yield* seedWorkspace('file-hidden')
        const other = yield* seedWorkspace('file-foreign')
        const parent = yield* seedRun(of, 'parent', branch)
        const veiled = yield* seedRun(of, 'veiled', branch, parent)
        const privateTeam = `${of.workspaceId}-private`
        yield* onBranchUnder(of, parent)
        yield* inApp(
          Effect.flatMap(KitmanDb, db =>
            db.insert(teams).values({
              id: privateTeam,
              organizationId: of.workspaceId,
              name: privateTeam,
              visibility: 'private',
              createdAt: toDate(wallClockMillis()),
              updatedAt: toDate(wallClockMillis())
            })
          )
        )
        yield* setRun(veiled, { teamId: privateTeam })

        const unknown = refusalOf(yield* readFile(of, createId()))

        expect(unknown).toMatchObject({ status: 404, message: 'Run File not found' })

        const hidden = [
          yield* seedFile(of, yield* seedRun(of, 'unrelated', branch)),
          yield* seedFile(of, veiled, { teamId: privateTeam }),
          yield* seedFile(of, veiled, { teamId: privateTeam, status: 'expired', reason: 'retention' }),
          yield* seedFile(of, of.runId, { purpose: 'checkpoint', name: 'session.zst' }),
          other.keptId
        ]

        for (const fileId of hidden) expect(refusalOf(yield* readFile(of, fileId))).toEqual(unknown)

        // Every reader of a Run in the private Team may read that Team's Runs.
        yield* setRun(of.runId, { teamId: privateTeam })
        yield* expectRead(of, of.runId)
        yield* expectRead(of, veiled)
      }),
    30_000
  )

  it.live(
    'refuses a file no longer kept with its reason',
    () =>
      Effect.gen(function* () {
        const of = yield* seedWorkspace('file-gone')

        const gone = [
          [
            { status: 'expired', reason: 'retention' },
            "The file expired with the Workspace's retention for Run Files."
          ],
          [
            { status: 'expired', reason: 'pruned' },
            'Kitman expired the file to make room for newer Run Files once Workspace storage was full.'
          ],
          [{ status: 'removed', reason: 'It shows a secret' }, 'The file was removed.'],
          [{ status: 'uploading' }, 'The upload of the file has not finished.']
        ] as const

        for (const [set, message] of gone)
          expect(refusalOf(yield* readFile(of, yield* seedFile(of, of.runId, set)))).toEqual({
            status: 409,
            code: 'run_file_unavailable',
            message
          })
      }),
    30_000
  )

  it.live(
    'takes only the credential of the attempt, while its lease is live',
    () =>
      Effect.gen(function* () {
        const of = yield* seedWorkspace('file-credential')
        const other = yield* seedWorkspace('file-crossed')

        expect((yield* readFile(of, of.keptId, other.headers)).status).toBe(403)
        yield* leaseOf(of.attemptId, { leaseExpiresAt: toDate(wallClockMillis() - 1_000) })
        expect((yield* readFile(of, of.keptId)).status).toBe(409)
      }),
    30_000
  )
})

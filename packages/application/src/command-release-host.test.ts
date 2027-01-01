import { describe, expect, it } from '@effect/vitest'
import type { RepositoryReleaseCommand } from '@kitman/core'
import { Notifications } from '@kitman/tasks/application'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb } from './db'
import { ApplicationError } from './errors'
import { EventService } from './event.service'
import { ExternalEffectLedger } from './external-effect-ledger'
import { ForgeProviderError } from './forge-errors'
import {
  EffectUnconfirmedError,
  ForgeWrites,
  HostEffects,
  HostEffectsLive,
  type RunChangeRequests,
  type RunReleases,
  type TaggedRelease
} from './host-effect'
import type { CommandReleaseOutcome } from './mission-delivery-grant'
import { ProgramRunStore, type ProgramLease } from './program-run.store'
import { ReleaseHistories } from './release-records'

const lease: ProgramLease = {
  workUnitId: 'wu-1',
  leaseOwnerId: 'runner-1',
  runnerReplicaId: 'rep-1',
  leaseId: 'lease-1',
  attempt: 1,
  fencingToken: 'fence-1',
  capacitySlot: 'slot-1'
}

const A = 'a'.repeat(40)

const B = 'b'.repeat(40)

const C = 'c'.repeat(40)

const target = {
  workspaceId: 'ws-1',
  teamId: 'team-1',
  runId: 'run-1',
  rootRunId: 'run-1',
  repository: {
    workspaceId: 'ws-1',
    repoBindingId: 'repo-1',
    provider: 'github' as const,
    host: 'github.com',
    owner: 'acme',
    name: 'app',
    providerRepositoryId: '123'
  },
  baseBranch: 'main',
  defaultTargetBranch: 'main'
}

const unused = () => Effect.die(new Error('unexpected call'))

type RecordedReleaseInput = Parameters<ProgramRunStore['Service']['recordReleased']>[1]

type SettledCall = {
  readonly runId: string
  readonly stepKey: string
  readonly outcome: CommandReleaseOutcome
}

type HarnessOptions = {
  readonly releaseCommand?: () => Effect.Effect<RepositoryReleaseCommand, Error>
  readonly tagged?: (tag: string) => Effect.Effect<TaggedRelease | null, Error>
  readonly listTags?: () => Effect.Effect<Readonly<Record<string, string>>, Error>
  readonly branchHead?: () => Effect.Effect<string | null, Error>
  readonly contains?: (revision: string, ancestor: string) => Effect.Effect<boolean, Error>
  readonly requireCommandReleaseStep?: (step: {
    readonly stepKey: string
    readonly tag: string
    readonly revision: string
  }) => Effect.Effect<void, Error>
}

const makeHarness = (options: HarnessOptions = {}) => {
  const recordReleased: RecordedReleaseInput[] = []
  const settled: SettledCall[] = []

  const calls = {
    releaseCommand: 0,
    tagged: 0,
    listTags: 0,
    branchHead: 0,
    publish: 0,
    readReleasedQueries: 0,
    recordReleased,
    settled
  }

  const releases: RunReleases = {
    adapterVersion: 'github.v1',
    accountScopeDigest: 'digest',
    publish: () =>
      Effect.sync(() => {
        calls.publish++

        return { tag: 'v2.0.0', revision: B, url: 'https://example/releases/v2.0.0' }
      }),
    find: () => Effect.succeed(null),
    tagged: ({ tag }) =>
      Effect.suspend(() => {
        calls.tagged++

        return (options.tagged ?? (() => Effect.succeed(null)))(tag)
      }),
    listTags: () =>
      Effect.suspend(() => {
        calls.listTags++

        return (options.listTags ?? (() => Effect.succeed({ 'v1.0.0': A })))()
      }),
    releaseCommand: () =>
      Effect.suspend((): Effect.Effect<RepositoryReleaseCommand, Error> => {
        calls.releaseCommand++

        return (
          options.releaseCommand ??
          (() => Effect.succeed({ status: 'configured', command: 'bun run release', configFile: 'kitman.config.ts' }))
        )()
      })
  }

  const changeRequests = Layer.mock(ForgeWrites)({
    comments: unused,
    changeRequests: () =>
      Effect.succeed(
        // SAFETY: only branchHead and contains are called by command-release host effects; any other call throws.
        new Proxy({} as RunChangeRequests, {
          get: (_target, property) => {
            if (property === 'branchHead')
              return () =>
                Effect.suspend(() => {
                  calls.branchHead++

                  return (options.branchHead ?? (() => Effect.succeed(A)))()
                })

            if (property === 'contains')
              return ({ revision, ancestor }: { readonly revision: string; readonly ancestor: string }) =>
                (options.contains ?? (() => Effect.succeed(false)))(revision, ancestor)

            return unused
          }
        })
      ),
    releases: () => Effect.succeed(releases),
    configuration: unused
  })

  const programsLayer = Layer.mock(ProgramRunStore)({
    repositoryTarget: () => Effect.succeed(target),
    requireCommandReleaseStep: (_lease, step) => (options.requireCommandReleaseStep ?? (() => Effect.void))(step),
    recordReleased: (_lease, release) =>
      Effect.sync(() => {
        calls.recordReleased.push(release)

        return 'rel-1'
      }),
    settleCommandReleaseTagAct: entry =>
      Effect.sync(() => {
        calls.settled.push(entry)

        return { settled: entry.outcome.status !== 'unverifiable', revoked: entry.outcome.status === 'violation' }
      })
  })

  // SAFETY: readPendingRelease only runs a single select().from().innerJoin().where().orderBy().limit() chain.
  const dbMock: KitmanDb['Service'] = new Proxy({} as KitmanDb['Service'], {
    get: (_target, property) => {
      if (property !== 'select') return unused

      return () => {
        calls.readReleasedQueries++

        const chain = {
          from: () => chain,
          innerJoin: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: () => Effect.succeed([])
        }

        return chain
      }
    }
  })

  const dbLayer = Layer.succeed(KitmanDb, dbMock)

  const layer = HostEffectsLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        programsLayer,
        changeRequests,
        Layer.mock(EventService)({}),
        Layer.mock(ExternalEffectLedger)({}),
        dbLayer,
        Layer.mock(ReleaseHistories)({}),
        Layer.mock(Notifications)({})
      )
    )
  )

  return { calls, layer }
}

describe('HostEffects command-release integration', () => {
  it.effect('returns none with zero extra forge reads when commands.release is not configured', () => {
    const { calls, layer } = makeHarness({
      releaseCommand: () => Effect.succeed({ status: 'none' })
    })

    return Effect.gen(function* () {
      const effects = yield* HostEffects
      const result = yield* effects.prepareCommandRelease(lease, { tag: 'v2.0.0', revision: B })

      expect(result).toEqual({ status: 'none' })
      expect(calls.releaseCommand).toBe(1)
      expect(calls.tagged).toBe(0)
      expect(calls.branchHead).toBe(0)
      expect(calls.listTags).toBe(0)
    }).pipe(Effect.provide(layer))
  })

  it.effect('fails closed as unverifiable when commands.release is unread', () => {
    const { calls, layer } = makeHarness({
      releaseCommand: () => Effect.succeed({ status: 'unread', reason: 'external extends refused' })
    })

    return Effect.gen(function* () {
      const effects = yield* HostEffects
      const result = yield* effects.prepareCommandRelease(lease, { tag: 'v2.0.0', revision: B })

      expect(result).toMatchObject({
        status: 'unverifiable',
        tag: 'v2.0.0',
        detail: 'external extends refused'
      })
      expect(calls.tagged).toBe(0)
      expect(calls.branchHead).toBe(0)
      expect(calls.listTags).toBe(0)
    }).pipe(Effect.provide(layer))
  })

  it.effect('returns unverifiable on all symmetric TOCTOU disagreements in prepareCommandRelease', () =>
    Effect.gen(function* () {
      const cases = [
        { tagged: { revision: B }, listTags: { 'v1.0.0': A } },
        { tagged: null, listTags: { 'v1.0.0': A, 'v2.0.0': B } },
        { tagged: { revision: B }, listTags: { 'v1.0.0': A, 'v2.0.0': C } }
      ]

      for (const testCase of cases) {
        const { layer } = makeHarness({
          tagged: () => Effect.succeed(testCase.tagged),
          listTags: () => Effect.succeed(testCase.listTags)
        })

        const result = yield* Effect.flatMap(HostEffects, effects =>
          effects.prepareCommandRelease(lease, { tag: 'v2.0.0', revision: B })
        ).pipe(Effect.provide(layer))

        expect(result.status).toBe('unverifiable')
      }
    })
  )

  it.effect('classifies pre-existing tags cleanly as TAG_RELEASED, TAG_EXISTS, or TAG_ELSEWHERE', () =>
    Effect.gen(function* () {
      const released = makeHarness({
        tagged: () => Effect.succeed({ revision: B, url: 'https://example/releases/v2.0.0' }),
        listTags: () => Effect.succeed({ 'v2.0.0': B })
      })

      expect(
        yield* Effect.flatMap(HostEffects, e => e.prepareCommandRelease(lease, { tag: 'v2.0.0', revision: B })).pipe(
          Effect.provide(released.layer)
        )
      ).toMatchObject({ status: 'taken', releasedByOther: true, reason: expect.stringContaining('TAG_RELEASED') })

      const bareSame = makeHarness({
        tagged: () => Effect.succeed({ revision: B }),
        listTags: () => Effect.succeed({ 'v2.0.0': B })
      })

      expect(
        yield* Effect.flatMap(HostEffects, e => e.prepareCommandRelease(lease, { tag: 'v2.0.0', revision: B })).pipe(
          Effect.provide(bareSame.layer)
        )
      ).toMatchObject({ status: 'taken', releasedByOther: false, reason: expect.stringContaining('TAG_EXISTS') })

      const elsewhere = makeHarness({
        tagged: () => Effect.succeed({ revision: C }),
        listTags: () => Effect.succeed({ 'v2.0.0': C })
      })

      expect(
        yield* Effect.flatMap(HostEffects, e => e.prepareCommandRelease(lease, { tag: 'v2.0.0', revision: B })).pipe(
          Effect.provide(elsewhere.layer)
        )
      ).toMatchObject({ status: 'taken', releasedByOther: false, reason: expect.stringContaining('TAG_ELSEWHERE') })
    })
  )

  it.effect('propagates transient forge errors through waitingOnForge in prepareCommandRelease', () => {
    const { layer } = makeHarness({
      listTags: () => Effect.fail(new ForgeProviderError('GITHUB_HTTP_503', 'Service Unavailable'))
    })

    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        Effect.flatMap(HostEffects, e => e.prepareCommandRelease(lease, { tag: 'v2.0.0', revision: B }))
      )

      expect(error).toBeInstanceOf(EffectUnconfirmedError)
      expect(error.message).toContain('Service Unavailable')
    }).pipe(Effect.provide(layer))
  })

  it.effect('records verified tag and settles act as tagged on command-failed-after-push without publishing', () => {
    const { calls, layer } = makeHarness({
      tagged: () => Effect.succeed({ revision: B, url: 'https://example/releases/v2.0.0' }),
      listTags: () => Effect.succeed({ 'v1.0.0': A, 'v2.0.0': B }),
      branchHead: () => Effect.succeed(A)
    })

    return Effect.gen(function* () {
      const effects = yield* HostEffects

      const result = yield* effects.verifyCommandRelease(lease, {
        tag: 'v2.0.0',
        revision: B,
        branch: 'main',
        preRunBranchHead: A,
        preRunTags: { 'v1.0.0': A },
        commandStatus: 'failed',
        commandStep: 'publish/release',
        title: 'Release 2.0.0',
        notes: 'Notes'
      })

      expect(result.status).toBe('command-failed-after-push')
      expect(calls.publish).toBe(0)
      expect(calls.recordReleased).toHaveLength(1)
      expect(calls.readReleasedQueries).toBe(1)
      expect(calls.settled).toEqual([
        {
          runId: 'run-1',
          stepKey: 'publish/release',
          outcome: expect.objectContaining({ status: 'command-failed-after-push', revision: B })
        }
      ])
    }).pipe(Effect.provide(layer))
  })

  it.effect(
    'settles violation act without recording release and passes violation to settleCommandReleaseTagAct',
    () => {
      const { calls, layer } = makeHarness({
        tagged: () => Effect.succeed({ revision: C }),
        listTags: () => Effect.succeed({ 'v1.0.0': A, 'v2.0.0': C }),
        branchHead: () => Effect.succeed(A)
      })

      return Effect.gen(function* () {
        const effects = yield* HostEffects

        const result = yield* effects.verifyCommandRelease(lease, {
          tag: 'v2.0.0',
          revision: B,
          branch: 'main',
          preRunBranchHead: A,
          preRunTags: { 'v1.0.0': A },
          commandStatus: 'succeeded',
          commandStep: 'publish/release',
          title: 'Release 2.0.0',
          notes: 'Notes'
        })

        expect(result.status).toBe('violation')
        expect(calls.recordReleased).toHaveLength(0)
        expect(calls.publish).toBe(0)
        expect(calls.settled).toEqual([
          { runId: 'run-1', stepKey: 'publish/release', outcome: expect.objectContaining({ status: 'violation' }) }
        ])
      }).pipe(Effect.provide(layer))
    }
  )

  it.effect(
    'returns unverifiable and notifies settleCommandReleaseTagAct without recording on forge read failure',
    () => {
      const { calls, layer } = makeHarness({
        listTags: () => Effect.fail(new ForgeProviderError('GITHUB_HTTP_500', 'boom'))
      })

      return Effect.gen(function* () {
        const effects = yield* HostEffects

        const result = yield* effects.verifyCommandRelease(lease, {
          tag: 'v2.0.0',
          revision: B,
          branch: 'main',
          preRunBranchHead: A,
          preRunTags: { 'v1.0.0': A },
          commandStatus: 'succeeded',
          commandStep: 'publish/release',
          title: 'Release 2.0.0',
          notes: 'Notes'
        })

        expect(result.status).toBe('unverifiable')
        expect(calls.recordReleased).toHaveLength(0)
        expect(calls.settled).toEqual([
          { runId: 'run-1', stepKey: 'publish/release', outcome: expect.objectContaining({ status: 'unverifiable' }) }
        ])
      }).pipe(Effect.provide(layer))
    }
  )

  it.effect('refuses verifyCommandRelease when commandStep does not match a release verification row', () => {
    const { calls, layer } = makeHarness({
      requireCommandReleaseStep: ({ stepKey, tag, revision }) =>
        Effect.fail(
          new ApplicationError(
            'step_refused',
            `Step "${stepKey}" is not a "release" verification for tag "${tag}" at ${revision}`
          )
        )
    })

    return Effect.gen(function* () {
      const effects = yield* HostEffects

      const error = yield* Effect.flip(
        effects.verifyCommandRelease(lease, {
          tag: 'v2.0.0',
          revision: B,
          branch: 'main',
          preRunBranchHead: A,
          preRunTags: { 'v1.0.0': A },
          commandStatus: 'succeeded',
          commandStep: 'other/step',
          title: 'Release 2.0.0',
          notes: 'Notes'
        })
      )

      expect(error).toMatchObject({ code: 'step_refused' })
      expect(calls.tagged).toBe(0)
      expect(calls.listTags).toBe(0)
      expect(calls.recordReleased).toHaveLength(0)
      expect(calls.settled).toHaveLength(0)
    }).pipe(Effect.provide(layer))
  })
})

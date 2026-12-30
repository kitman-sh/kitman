import { describe, expect, it } from '@effect/vitest'
import { TestFailure } from '@kitman/core/test-failure'
import * as Effect from 'effect/Effect'
import { verifyCommandRelease, type CommandReleaseVerifierDeps, type VerifyCommandReleaseInput } from './forge-effects'

const A = 'a'.repeat(40)

const B = 'b'.repeat(40)

const C = 'c'.repeat(40)

const D = 'd'.repeat(40)

const E = 'e'.repeat(40)

const baseInput = (overrides: Partial<VerifyCommandReleaseInput> = {}): VerifyCommandReleaseInput => ({
  tag: 'v2.0.0',
  expectedRevision: B,
  branch: 'main',
  preRunBranchHead: B,
  preRunTags: { 'v1.0.0': A },
  commandStatus: 'succeeded',
  ...overrides
})

const makeDeps = (
  overrides: {
    readonly tagged?: CommandReleaseVerifierDeps['releases']['tagged']
    readonly listTags?: CommandReleaseVerifierDeps['releases']['listTags']
    readonly branchHead?: CommandReleaseVerifierDeps['changeRequests']['branchHead']
    readonly contains?: CommandReleaseVerifierDeps['changeRequests']['contains']
  } = {}
) => {
  const recorded: Parameters<CommandReleaseVerifierDeps['recordRelease']>[0][] = []
  const containsCalls: { readonly revision: string; readonly ancestor: string }[] = []

  const deps: CommandReleaseVerifierDeps = {
    releases: {
      tagged: overrides.tagged ?? (() => Effect.succeed({ revision: B, url: 'https://forge.test/releases/v2.0.0' })),
      listTags: overrides.listTags ?? (() => Effect.succeed({ 'v1.0.0': A, 'v2.0.0': B }))
    },
    changeRequests: {
      branchHead: overrides.branchHead ?? (() => Effect.succeed(B)),
      contains:
        overrides.contains ??
        (input => {
          containsCalls.push(input)

          return Effect.succeed(false)
        })
    },
    recordRelease: verified =>
      Effect.sync(() => {
        recorded.push(verified)
      })
  }

  return { deps, recorded, containsCalls }
}

describe('verifyCommandRelease', () => {
  it.effect('returns unverifiable without recording when any forge read fails', () =>
    Effect.gen(function* () {
      const boom = () => Effect.fail(new TestFailure({ message: 'network unreachable' }))

      for (const override of [
        { tagged: boom },
        { branchHead: boom },
        { listTags: boom },
        {
          listTags: () => Effect.succeed({ 'v1.0.0': A, 'v2.0.0': B, 'other-new': C }),
          contains: boom
        }
      ]) {
        const { deps, recorded } = makeDeps(override)
        const result = yield* verifyCommandRelease(baseInput(), deps)

        expect(result).toMatchObject({ status: 'unverifiable', tag: 'v2.0.0', detail: 'network unreachable' })
        expect(recorded).toEqual([])
      }
    })
  )

  it.effect('reports wrong-revision violation with expected and actual revisions without recording', () =>
    Effect.gen(function* () {
      const { deps, recorded } = makeDeps({
        tagged: () => Effect.succeed({ revision: C }),
        listTags: () => Effect.succeed({ 'v1.0.0': A, 'v2.0.0': C })
      })

      const result = yield* verifyCommandRelease(baseInput(), deps)

      expect(result).toMatchObject({
        status: 'violation',
        tag: 'v2.0.0',
        violations: [{ kind: 'wrong-revision', tag: 'v2.0.0', expectedRevision: B, actualRevision: C }]
      })
      expect(recorded).toEqual([])
    })
  )

  it.effect('reports branch-moved violation with before and after heads without recording', () =>
    Effect.gen(function* () {
      const { deps, recorded } = makeDeps({ branchHead: () => Effect.succeed(C) })
      const result = yield* verifyCommandRelease(baseInput(), deps)

      expect(result).toMatchObject({
        status: 'violation',
        tag: 'v2.0.0',
        violations: [{ kind: 'branch-moved', branch: 'main', expectedHead: B, actualHead: C }]
      })
      expect(recorded).toEqual([])

      const deleted = makeDeps({ branchHead: () => Effect.succeed(null) })
      expect(yield* verifyCommandRelease(baseInput(), deleted.deps)).toMatchObject({
        status: 'violation',
        violations: [{ kind: 'branch-moved', branch: 'main', expectedHead: B, actualHead: null }]
      })
      expect(deleted.recorded).toEqual([])
    })
  )

  it.effect('reports extra-tag violation for a new tag at expectedRevision or an unreachable commit', () =>
    Effect.gen(function* () {
      const { deps, recorded, containsCalls } = makeDeps({
        listTags: () =>
          Effect.succeed({
            'v1.0.0': A,
            'v2.0.0': B,
            'v2.0.0-dup': B,
            'z-new': D,
            'a-new': D
          })
      })

      const result = yield* verifyCommandRelease(baseInput(), deps)

      expect(result).toMatchObject({
        status: 'violation',
        tag: 'v2.0.0',
        violations: [
          {
            kind: 'extra-tag',
            tags: [
              { name: 'a-new', revision: D },
              { name: 'v2.0.0-dup', revision: B },
              { name: 'z-new', revision: D }
            ]
          }
        ]
      })
      expect(containsCalls).toEqual([{ revision: B, ancestor: D }])
      expect(recorded).toEqual([])
    })
  )

  it.effect('treats an unknown new tag commit as extra-tag when preRunBranchHead is null', () =>
    Effect.gen(function* () {
      const { deps, recorded } = makeDeps({
        branchHead: () => Effect.succeed(null),
        listTags: () => Effect.succeed({ 'v1.0.0': A, 'v2.0.0': B, 'sneaky-tag': C })
      })

      const result = yield* verifyCommandRelease(baseInput({ preRunBranchHead: null }), deps)

      expect(result).toMatchObject({
        status: 'violation',
        violations: [{ kind: 'extra-tag', tags: [{ name: 'sneaky-tag', revision: C }] }]
      })
      expect(recorded).toEqual([])
    })
  )

  it.effect('returns tag-missing without recording when no violation occurred', () =>
    Effect.gen(function* () {
      const { deps, recorded } = makeDeps({
        tagged: () => Effect.succeed(null),
        listTags: () => Effect.succeed({ 'v1.0.0': A })
      })

      const result = yield* verifyCommandRelease(baseInput(), deps)

      expect(result).toMatchObject({ status: 'tag-missing', tag: 'v2.0.0' })
      expect(recorded).toEqual([])
    })
  )

  it.effect('records and returns published when tag is at expectedRevision and command exited 0', () =>
    Effect.gen(function* () {
      const { deps, recorded } = makeDeps({
        tagged: () =>
          Effect.succeed({
            revision: B.toUpperCase(),
            url: 'https://forge.test/releases/v2.0.0',
            title: 'v2.0.0',
            notes: 'Notes',
            prerelease: false
          })
      })

      const result = yield* verifyCommandRelease(baseInput(), deps)

      expect(result).toEqual({
        status: 'published',
        tag: 'v2.0.0',
        revision: B.toUpperCase(),
        url: 'https://forge.test/releases/v2.0.0',
        title: 'v2.0.0',
        notes: 'Notes',
        prerelease: false
      })
      expect(recorded).toEqual([
        {
          tag: 'v2.0.0',
          revision: B.toUpperCase(),
          url: 'https://forge.test/releases/v2.0.0',
          title: 'v2.0.0',
          notes: 'Notes',
          prerelease: false
        }
      ])
    })
  )

  it.effect('records and returns command-failed-after-push when command failed or was interrupted', () =>
    Effect.gen(function* () {
      for (const commandStatus of ['failed', 'interrupted'] as const) {
        const { deps, recorded } = makeDeps()
        const result = yield* verifyCommandRelease(baseInput({ commandStatus }), deps)

        expect(result).toMatchObject({
          status: 'command-failed-after-push',
          commandStatus,
          tag: 'v2.0.0',
          revision: B,
          url: 'https://forge.test/releases/v2.0.0'
        })
        expect(result.status === 'command-failed-after-push' ? result.reason : '').toContain(
          commandStatus === 'interrupted' ? 'was interrupted' : 'failed'
        )
        expect(result.status === 'command-failed-after-push' ? result.reason : '').toContain('v2.0.0')
        expect(recorded).toEqual([{ tag: 'v2.0.0', revision: B, url: 'https://forge.test/releases/v2.0.0' }])
      }
    })
  )

  it.effect('ignores unrelated new tags pointing at pre-existing or reachable commits and succeeds', () =>
    Effect.gen(function* () {
      const { deps, recorded, containsCalls } = makeDeps({
        listTags: () =>
          Effect.succeed({
            'v1.0.0': A,
            'v2.0.0': D,
            'unrelated-existing-tag-commit': A,
            'unrelated-branch-head-commit': E,
            'unrelated-reachable-commit': C
          }),
        contains: input => {
          containsCalls.push(input)

          return Effect.succeed(input.ancestor === C)
        }
      })

      const result = yield* verifyCommandRelease(
        baseInput({ expectedRevision: D, preRunBranchHead: E, preRunTags: { 'v1.0.0': A } }),
        {
          ...deps,
          releases: {
            ...deps.releases,
            tagged: () => Effect.succeed({ revision: D, url: 'https://forge.test/releases/v2.0.0' })
          },
          changeRequests: {
            ...deps.changeRequests,
            branchHead: () => Effect.succeed(E)
          }
        }
      )

      expect(result).toEqual({
        status: 'published',
        tag: 'v2.0.0',
        revision: D,
        url: 'https://forge.test/releases/v2.0.0'
      })
      expect(containsCalls).toEqual([{ revision: E, ancestor: C }])
      expect(recorded).toEqual([{ tag: 'v2.0.0', revision: D, url: 'https://forge.test/releases/v2.0.0' }])
    })
  )

  it.effect('treats prototype property tag names safely as new tags', () =>
    Effect.gen(function* () {
      const { deps, recorded } = makeDeps({
        listTags: () => Effect.succeed({ 'v1.0.0': A, 'v2.0.0': B, toString: B })
      })

      const result = yield* verifyCommandRelease(baseInput(), deps)

      expect(result).toMatchObject({
        status: 'violation',
        violations: [{ kind: 'extra-tag', tags: [{ name: 'toString', revision: B }] }]
      })
      expect(recorded).toEqual([])
    })
  )

  it.effect('returns unverifiable without recording when tagged and listTags disagree on the target tag', () =>
    Effect.gen(function* () {
      const cases = [
        {
          name: 'tagged at expected revision while listTags shows another revision',
          tagged: () => Effect.succeed({ revision: B }),
          listTags: () => Effect.succeed({ 'v1.0.0': A, 'v2.0.0': C })
        },
        {
          name: 'tagged at expected revision while listTags omits target tag',
          tagged: () => Effect.succeed({ revision: B }),
          listTags: () => Effect.succeed({ 'v1.0.0': A })
        },
        {
          name: 'tagged null while listTags includes target tag',
          tagged: () => Effect.succeed(null),
          listTags: () => Effect.succeed({ 'v1.0.0': A, 'v2.0.0': B })
        }
      ]

      for (const testCase of cases) {
        const { deps, recorded } = makeDeps({ tagged: testCase.tagged, listTags: testCase.listTags })
        const result = yield* verifyCommandRelease(baseInput(), deps)

        expect(result.status).toBe('unverifiable')
        expect(recorded).toEqual([])
      }
    })
  )

  it.effect('sorts extra-tag names using locale-independent code-unit order', () =>
    Effect.gen(function* () {
      const { deps } = makeDeps({
        listTags: () => Effect.succeed({ 'v1.0.0': A, 'v2.0.0': B, 'a-tag': B, 'B-tag': B })
      })

      const result = yield* verifyCommandRelease(baseInput(), deps)

      expect(result).toMatchObject({
        status: 'violation',
        violations: [
          {
            kind: 'extra-tag',
            tags: [
              { name: 'B-tag', revision: B },
              { name: 'a-tag', revision: B }
            ]
          }
        ]
      })
    })
  )
})

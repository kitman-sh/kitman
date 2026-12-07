import { describe, expect, it } from '@effect/vitest'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import {
  auto,
  Bump,
  type BumpPolicyService,
  calver,
  conventionalCommits,
  defineLoop,
  fixedBump,
  labelBump,
  outcomeBump,
  missionVersion,
  retiredSchemeReason,
  semverTags,
  testLoop,
  type ReleaseChange,
  type TagVersions,
  type TestLoopScript,
  type VersionRequest,
  type VersionSchemeName,
  VersionSchemeInputName,
  type VersionSchemeService,
  versionScheme,
  versionSchemeLayer
} from './index'

/** A Loop that asks `scheme` for the versions of `request` and gives them as its Output. */
const asking = (scheme: VersionSchemeService, request: Omit<VersionRequest, 'step'>) =>
  defineLoop({
    id: 'versions',
    title: 'Versions',
    input: Schema.Struct({}),
    output: Schema.Json,
    agents: {},
    checkout: 'read',
    capabilities: ['verify'],
    run: () => Effect.map(scheme.versions({ step: 'version', ...request }), read => read ?? null)
  })

const read = (
  scheme: VersionSchemeService,
  request: Omit<VersionRequest, 'step'>,
  versions: TestLoopScript['versions'] = {}
) =>
  Effect.gen(function* () {
    const run = yield* testLoop(asking(scheme, request), { input: {}, versions })

    if (!Exit.isSuccess(run.result)) throw new Error(String(run.result.cause))

    return { versions: run.result.value, steps: run.steps.map(step => step.name), launches: run.versionsLaunches }
  })

const tags: TagVersions = {
  revision: 'abc123',
  previous: { tag: '0.13.2', version: '0.13.2', revision: 'abc000' },
  next: { major: '1.0.0', minor: '0.14.0', patch: '0.13.3' }
}

const rcTagged = (highest: number): TagVersions => ({
  ...tags,
  series: [{ series: '0.14.0-rc.', highest }]
})

describe('mission-version', () => {
  const project = { plannedVersion: '0.14.0' }

  it.effect('gives the next release candidate for a Milestone and the plain version at the Project’s close', () =>
    Effect.gen(function* () {
      const milestone = yield* read(
        missionVersion,
        { revision: 'abc123', project: { ...project, candidate: true } },
        { version: rcTagged(2) }
      )

      expect(milestone.versions).toEqual({
        revision: 'abc123',
        previous: tags.previous,
        next: { major: '0.14.0-rc.3', minor: '0.14.0-rc.3', patch: '0.14.0-rc.3' }
      })
      expect(milestone.launches).toEqual([
        { step: 'version', revision: 'abc123', series: ['0.14.0-rc.', 'v0.14.0-rc.'] }
      ])

      const first = yield* read(missionVersion, { revision: 'abc123', project: { ...project, candidate: true } })

      expect(first.versions).toMatchObject({ next: { minor: '0.14.0-rc.1' } })

      const close = yield* read(
        missionVersion,
        { revision: 'abc123', project: { ...project, candidate: false } },
        {
          version: tags
        }
      )

      expect(close.versions).toMatchObject({ next: { major: '0.14.0', minor: '0.14.0', patch: '0.14.0' } })
    })
  )

  it.effect(
    'puts the prefix given on the version and counts its candidates with it, else keeps the v earlier tags use and counts candidates with v or none',
    () =>
      Effect.gen(function* () {
        const web = yield* read(
          missionVersion,
          { revision: 'abc123', prefix: 'web-v', project: { ...project, candidate: true } },
          { version: { ...rcTagged(1), previous: { tag: 'web-v0.13.0', version: '0.13.0', revision: 'abc000' } } }
        )

        expect(web.versions).toMatchObject({ previous: { tag: 'web-v0.13.0' }, next: { minor: 'web-v0.14.0-rc.2' } })
        expect(web.launches).toEqual([{ step: 'version', revision: 'abc123', prefix: 'web-v', series: ['0.14.0-rc.'] }])

        const kept = yield* read(
          missionVersion,
          { revision: 'abc123', project: { ...project, candidate: true } },
          {
            version: {
              ...tags,
              previous: { tag: 'v0.13.2', version: '0.13.2', revision: 'abc000' },
              series: [
                { series: '0.14.0-rc.', highest: 7 },
                { series: 'v0.14.0-rc.', highest: 1 }
              ]
            }
          }
        )

        expect(kept.versions).toMatchObject({ next: { minor: 'v0.14.0-rc.8' } })

        const close = yield* read(
          missionVersion,
          { revision: 'abc123', prefix: 'web-v', project: { ...project, candidate: false } },
          { version: tags }
        )

        expect(close.versions).toMatchObject({ next: { patch: 'web-v0.14.0' } })
      })
  )

  it.effect(
    'keeps the named version and its candidates whatever later patch is tagged, unless a revert reopened it',
    () =>
      Effect.gen(function* () {
        const laterPatch = { version: { ...tags, series: [{ series: '0.14.', highest: 1 }] } }

        const named = yield* read(
          missionVersion,
          { revision: 'abc123', project: { ...project, candidate: false } },
          laterPatch
        )

        expect(named.versions).toMatchObject({ next: { patch: '0.14.0' } })
        expect(named.launches).toEqual([{ step: 'version', revision: 'abc123' }])

        const candidate = yield* read(
          missionVersion,
          { revision: 'abc123', project: { ...project, candidate: true } },
          {
            version: {
              ...rcTagged(2),
              series: [
                { series: '0.14.0-rc.', highest: 2 },
                { series: '0.14.', highest: 0 }
              ]
            }
          }
        )

        expect(candidate.versions).toMatchObject({ next: { patch: '0.14.0-rc.3' } })
      })
  )

  it.effect('moves to the first free patch once a revert reopened a Project whose close was released', () =>
    Effect.gen(function* () {
      const close = yield* read(
        missionVersion,
        { revision: 'abc123', project: { ...project, candidate: false, reopened: true } },
        { version: { ...tags, series: [{ series: '0.14.', highest: 0 }] } }
      )

      expect(close.versions).toMatchObject({ next: { major: '0.14.1', minor: '0.14.1', patch: '0.14.1' } })
      expect(close.launches).toEqual([{ step: 'version', revision: 'abc123', series: ['0.14.', 'v0.14.'] }])

      const milestone = yield* read(
        missionVersion,
        { revision: 'abc123', project: { ...project, candidate: true, reopened: true } },
        {
          version: { ...tags, series: [{ series: '0.14.', highest: 0 }] },
          'version:after-0.14.0': { ...tags, series: [{ series: '0.14.1-rc.', highest: 1 }] }
        }
      )

      expect(milestone.versions).toMatchObject({ next: { minor: '0.14.1-rc.2' } })
      expect(milestone.launches).toEqual([
        { step: 'version', revision: 'abc123', series: ['0.14.0-rc.', 'v0.14.0-rc.', '0.14.', 'v0.14.'] },
        { step: 'version:after-0.14.0', revision: 'abc123', series: ['0.14.1-rc.', 'v0.14.1-rc.'] }
      ])
    })
  )

  it.effect('gives no version, taking no Step, when the Project has no planned version', () =>
    Effect.gen(function* () {
      const unnamed = yield* read(missionVersion, {
        revision: 'abc123',
        project: { candidate: true }
      })

      expect(unnamed.versions).toBeNull()
      expect(unnamed.steps).toEqual([])
    })
  )
})

describe('semver-tags', () => {
  it.effect('takes no version from a Project with a planned one', () =>
    Effect.gen(function* () {
      const named = yield* read(
        semverTags,
        { revision: 'abc123', project: { plannedVersion: '0.11.0', candidate: false } },
        { version: tags }
      )

      expect(named.versions).toEqual(tags)
      expect(named.launches).toEqual([{ step: 'version', revision: 'abc123' }])
    })
  )
})

describe('auto', () => {
  it.effect('uses the Project’s planned version when it has one, and semver from tags otherwise', () =>
    Effect.gen(function* () {
      const planned = yield* read(
        auto,
        { revision: 'abc123', project: { plannedVersion: '0.14.0', candidate: false } },
        { version: tags }
      )

      expect(planned.versions).toMatchObject({ next: { minor: '0.14.0', patch: '0.14.0' } })

      const unplanned = yield* read(auto, { revision: 'abc123', project: { candidate: false } }, { version: tags })

      expect(unplanned.versions).toEqual(tags)
      expect(unplanned.launches).toEqual([{ step: 'version', revision: 'abc123' }])
    })
  )
})

describe('project-name', () => {
  it('is refused in Kit code and in an Input, naming mission-version', () => {
    const reason =
      "The project-name Version Scheme is gone: name mission-version, which reads the Project's planned version"

    expect(retiredSchemeReason('project-name')).toBe(reason)
    // SAFETY: Kit code in JavaScript can still pass the retired name that the type no longer allows.
    const retired = 'project-name' as VersionSchemeName

    expect(() => versionScheme(retired)).toThrow(reason)
    expect(() => versionSchemeLayer({ ...semverTags, name: 'project-name' })).toThrow(reason)

    const refused = Schema.decodeExit(VersionSchemeInputName)('project-name')

    expect(Exit.isFailure(refused)).toBe(true)
    expect(String(refused)).toContain('mission-version')
    expect(Exit.isSuccess(Schema.decodeExit(VersionSchemeInputName)('mission-version'))).toBe(true)
  })
})

describe('calver', () => {
  const on = (day: string) => calver({ today: Effect.succeed(DateTime.makeUnsafe(day)) })

  const counted = (series: string, highest?: number): TagVersions => ({
    revision: 'abc123',
    next: {},
    series: [{ series, ...(highest === undefined ? undefined : { highest }) }]
  })

  it.effect('counts MICRO up within the month, and from 0 in a new one', () =>
    Effect.gen(function* () {
      const first = yield* read(on('2026-11-03T10:00:00Z'), { revision: 'abc123' }, { version: counted('2026.11.') })

      const second = yield* read(
        on('2026-11-20T10:00:00Z'),
        { revision: 'abc123' },
        { version: counted('2026.11.', 0) }
      )

      const next = yield* read(on('2026-12-01T10:00:00Z'), { revision: 'abc123' }, { version: counted('2026.12.') })

      expect([first, second, next].map(({ versions }) => versions)).toMatchObject([
        { next: { minor: '2026.11.0' } },
        { next: { minor: '2026.11.1' } },
        { next: { minor: '2026.12.0' } }
      ])
      expect(first.launches).toEqual([
        { step: 'version', revision: 'abc123', prefix: '', series: ['2026.11.'], calver: 'YYYY.MM.MICRO' }
      ])
    })
  )

  it.effect('reads a format such as YY.0M.MICRO, with the prefix given', () =>
    Effect.gen(function* () {
      const read2 = yield* read(
        calver({ format: 'YY.0M.MICRO', today: Effect.succeed(DateTime.makeUnsafe('2026-03-09T00:00:00Z')) }),
        { revision: 'abc123', prefix: 'v' },
        { version: counted('26.03.', 4) }
      )

      expect(read2.versions).toMatchObject({ next: { patch: 'v26.03.5' } })
      expect(read2.launches).toEqual([
        { step: 'version', revision: 'abc123', prefix: 'v', series: ['26.03.'], calver: 'YY.0M.MICRO' }
      ])
    })
  )
})

/** The bump `policy` gives `changes`, asked from a Loop as Release asks it. */
const bumpBy = (policy: BumpPolicyService, changes: readonly ReleaseChange[]) =>
  Effect.gen(function* () {
    const run = yield* testLoop(
      defineLoop({
        id: 'bump',
        title: 'Bump',
        input: Schema.Struct({}),
        output: Bump,
        agents: {},
        checkout: 'none',
        capabilities: [],
        run: () => policy.bump(changes)
      }),
      { input: {} }
    )

    if (!Exit.isSuccess(run.result)) throw new Error(String(run.result.cause))

    return run.result.value
  })

describe('Bump Policies', () => {
  const change = (overrides: Partial<ReleaseChange> = {}): ReleaseChange => ({ changeRequest: '!1', ...overrides })

  it.effect('outcome: minor for a feature Task, patch otherwise, and never major', () =>
    Effect.gen(function* () {
      const feature = change({ tasks: [{ key: 'KIT-1', outcome: 'feature' }] })
      const bug = change({ tasks: [{ key: 'KIT-2', outcome: 'bug' }], commits: ['feat!: drop the v1 API'] })

      expect(yield* bumpBy(outcomeBump, [bug, feature])).toBe('minor')
      expect(yield* bumpBy(outcomeBump, [bug])).toBe('patch')
      expect(yield* bumpBy(outcomeBump, [])).toBe('patch')
    })
  )

  it.effect('conventional-commits: feat minor, fix patch, ! or BREAKING CHANGE major', () =>
    Effect.gen(function* () {
      const bump = (...commits: string[]) => bumpBy(conventionalCommits, [change({ commits })])

      expect(yield* bump('fix: round refunds', 'chore: bump deps')).toBe('patch')
      expect(yield* bump('fix: round refunds', 'feat(orders): faster totals')).toBe('minor')
      expect(yield* bump('feat(api)!: drop v1')).toBe('major')
      expect(yield* bump('fix: totals\n\nBREAKING CHANGE: totals are now in cents')).toBe('major')
      expect(yield* bumpBy(conventionalCommits, [change({ title: 'feat: release flows' })])).toBe('minor')
    })
  )

  it.effect('labels: the farthest bump whose label a Task or ChangeRequest has, patch when none', () =>
    Effect.gen(function* () {
      const policy = labelBump({ major: 'breaking', minor: 'enhancement' })

      expect(yield* bumpBy(policy, [change({ labels: ['enhancement'] })])).toBe('minor')
      expect(
        yield* bumpBy(policy, [change({ labels: ['enhancement'], tasks: [{ key: 'KIT-1', labels: ['breaking'] }] })])
      ).toBe('major')
      expect(yield* bumpBy(policy, [change({ labels: ['docs'] })])).toBe('patch')
    })
  )

  it.effect('fixed: always the bump given', () =>
    Effect.gen(function* () {
      expect(yield* bumpBy(fixedBump('patch'), [change({ tasks: [{ key: 'KIT-1', outcome: 'feature' }] })])).toBe(
        'patch'
      )
      expect(yield* bumpBy(fixedBump('major'), [])).toBe('major')
    })
  )
})

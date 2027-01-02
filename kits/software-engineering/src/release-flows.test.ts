import {
  bumpPolicy,
  bumpPolicyLayer,
  claim,
  command,
  compare,
  defineKit,
  defineLoop,
  loopManifest,
  runContext,
  semverTags,
  testLoop,
  type TestLoopScript,
  type TagVersions,
  versions,
  versionScheme,
  versionSchemeLayer,
  type VersionSchemeService
} from '@kitman-sh/sdk/loop'
import { describe, expect, it } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { Cut, loops, steps, VersionTaken } from '../kitman.config'

// The Kit code of the release flows guide (apps/web/content/docs/release-flows.md), as a Team's Kit writes it.

/** Trunk, releasing per Milestone, as Kit code: versions come from tags whatever a Project is called. */
const releaseFromTags = defineLoop({
  ...loops.release,
  when: (loops.release.when ?? []).map(clause =>
    clause.event === 'release.due' ? { ...clause, values: { scheme: 'semver-tags' } } : clause
  )
})

/** git-flow as Kit code: a Team Kit's Schedule lands the default branch, develop, into main every Monday and tags it. */
const gitFlow = defineKit({
  loops: [],
  schedules: {
    'weekly-release': {
      name: 'Weekly release',
      loop: 'release',
      input: { land: 'main' },
      rule: { frequency: 'weekly', daysOfWeek: [1], hour: 10, minute: 0 },
      timezone: 'Europe/Copenhagen'
    }
  }
})

/** Continuous delivery as Kit code: semver from tags and Conventional Commits, under the names Release uses by default. */
const continuousRelease = defineLoop({
  ...loops.release,
  provide: [
    versionSchemeLayer({ ...versionScheme('semver-tags'), name: 'auto' }),
    bumpPolicyLayer({ ...bumpPolicy('conventional-commits'), name: 'outcome' })
  ]
})

/** Calendar releases as Kit code: every Release is CalVer, however it starts. */
const calendarRelease = defineLoop({
  ...loops.release,
  provide: versionSchemeLayer({ ...versionScheme('calver', { calverFormat: 'YYYY.0M.MICRO' }), name: 'auto' })
})

/** A Version Scheme of a Team's own: semver from tags that stays on 0.x, so a breaking change bumps the minor. */
const zeroVer: VersionSchemeService = {
  name: 'zerover',
  versions: request =>
    Effect.map(semverTags.versions(request), read =>
      read?.next.minor === undefined ? read : { ...read, next: { ...read.next, major: read.next.minor } }
    )
}

const releaseOnZeroVer = defineLoop({ ...loops.release, provide: versionSchemeLayer(zeroVer) })

/** A `cut` that asks the repository's own approved `next-version` command for the tag. */
const cutFromScript = ({ input, revision }: typeof steps.cut.payloadSchema.Type) =>
  Effect.gen(function* () {
    const previousTag = (yield* versions('tags', { revision })).previous?.tag ?? null
    const asked = yield* command('next-version', { run: 'next-version', args: [previousTag ?? 'none'], revision })
    const tag = input.tag ?? (asked.status === 'exited' && asked.exitCode === 0 ? asked.lastLine.trim() : '')

    if (tag === '') return yield* new VersionTaken({ reason: 'next-version gave no version' })

    const contents =
      previousTag === null ? undefined : (yield* compare('contents', { base: previousTag, head: revision })).ahead

    return new Cut({
      tag,
      previousTag,
      changeRequests: contents?.changeRequests ?? [],
      unlinked: contents?.unlinked ?? 0
    })
  })

const releaseFromScript = defineLoop({
  ...loops.release,
  capabilities: [...loops.release.capabilities, 'run_command'],
  provide: steps.cut.layer(cutFromScript)
})

/** A Loop of a Team's own: Release's Steps, with a smoke test of its own between `approve` and `publish`. */
const smokeTestedRelease = defineLoop({
  id: 'smoke-tested-release',
  version: '1.0.0',
  title: 'Smoke-tested release',
  input: loops.release.input,
  output: Schema.Struct({ status: Schema.String, tag: Schema.optional(Schema.String) }),
  agents: { releaser: 'releaser' },
  checkout: 'read',
  capabilities: [...loops.release.capabilities, 'run_command'],
  run: input =>
    Effect.gen(function* () {
      const { revision } = yield* steps.gate(input.revision === undefined ? {} : { revision: input.revision })
      const { repository } = yield* runContext

      // One Release of a repository picks a version at a time, as the shipped Release holds it.
      yield* claim('repository', { resource: `release:${repository?.repoBinding.id}`, keep: 'run' })

      const cut = yield* steps.cut({ input, revision })
      let drafted = yield* steps.notes({ cut, revision })
      let answer = yield* steps.approve({ tag: cut.tag, notes: drafted.notes, head: revision })

      while (answer._tag === 'Edit') {
        drafted = yield* steps.notes({ cut, revision, redraft: { drafted, edit: answer.edit } })
        answer = yield* steps.approve({ tag: cut.tag, notes: drafted.notes, head: revision })
      }

      const smoke = yield* command('smoke', { run: 'smoke', args: [cut.tag], revision })

      if (smoke.status !== 'exited' || smoke.exitCode !== 0) return { status: 'smoke_failed', tag: cut.tag }

      const published = yield* steps.publish({
        tag: cut.tag,
        revision,
        title: drafted.title,
        notes: drafted.notes,
        previousTag: cut.previousTag
      })

      return { status: 'published', tag: published.tag }
    }).pipe(
      Effect.catchTags({
        GateFailed: () => Effect.succeed({ status: 'gate_failed' }),
        ServicesNotStarted: () => Effect.succeed({ status: 'services_not_started' }),
        NothingToRelease: () => Effect.succeed({ status: 'nothing_to_release' }),
        VersionTaken: () => Effect.succeed({ status: 'version_taken' }),
        Rejected: () => Effect.succeed({ status: 'rejected' }),
        TagTaken: () => Effect.succeed({ status: 'tag_taken' })
      })
    )
})

/** v0.13.2 released before the revision, and a breaking change since. */
const tags: TagVersions = {
  revision: 'gated-1',
  previous: { tag: 'v0.13.2', version: '0.13.2', revision: 'tagged-1' },
  next: { major: 'v1.0.0', minor: 'v0.14.0', patch: 'v0.13.3' }
}

const breaking = {
  base: 'a'.repeat(40),
  head: 'b'.repeat(40),
  mergeBase: 'a'.repeat(40),
  ahead: {
    commits: 1,
    unlinked: 0,
    changeRequests: [
      {
        id: 'cr-41',
        number: '!41',
        title: 'feat!: drop the v1 API',
        url: 'https://code.example/acme/app/-/merge_requests/41',
        mergedAt: '2026-11-20T10:00:00.000Z',
        tasks: []
      }
    ]
  },
  behind: { commits: 0, changeRequests: [], unlinked: 0 }
}

const released: string[] = []

/** A Release of the gated head that a person approves, with `deploy: false`. */
const script = (input: Readonly<Record<string, string>>, more: Partial<TestLoopScript> = {}): TestLoopScript => ({
  ...more,
  input: { deploy: false, ...input },
  context: {
    releaseTrigger: { trigger: 'manual', layer: 'team' },
    repository: {
      repoBinding: { id: 'repo-1', provider: 'gitlab', host: 'code.example', owner: 'acme', name: 'app' },
      defaultBranch: 'main'
    }
  },
  versions: { 'cut/version': tags, 'cut/tags': tags },
  comparisons: { 'cut/contents': breaking },
  verifications: { 'gate/verify': { revision: 'gated-1', tree: 't1', passed: true, checks: [] } },
  outputs: { 'notes/draft': { title: 'Release', notes: '- Drop the v1 API (!41)' } },
  answers: { 'approve/ask': 'release' },
  activities: {
    artifact: { run: () => Effect.succeed({ artifactId: 'artifact-1' }) },
    release: {
      run: request =>
        Effect.sync(() => {
          released.push(request.tag)

          return {
            tag: request.tag,
            revision: request.revision ?? 'gated-1',
            url: `https://code.example/${request.tag}`
          }
        })
    }
  }
})

const outputOf = <A>(result: Exit.Exit<A, unknown>) => {
  if (!Exit.isSuccess(result)) throw new Error(`The Run failed: ${String(result.cause)}`)

  return result.value
}

describe('the release flows as Kit code', () => {
  it('trunk per Milestone: every release.due clause of the fork versions from tags, and the ready start is untouched', async () => {
    const manifest = await Effect.runPromise(loopManifest(releaseFromTags))

    expect(manifest.when.map(clause => [clause.name, clause.values])).toEqual([
      ['milestone', { scheme: 'semver-tags' }],
      ['mission', { scheme: 'semver-tags' }],
      ['drain', { scheme: 'semver-tags' }],
      ['change-request-ready', undefined]
    ])
  })

  it("git-flow: the Kit's Schedule starts the shipped Release with an Input it takes", () => {
    const schedule = gitFlow.schedules?.['weekly-release']

    expect(schedule?.loop).toBe(loops.release.id)
    expect(Schema.decodeSync(loops.release.input)(schedule?.input)).toMatchObject({ land: 'main' })
  })

  it('continuous delivery: a fork that replaces the default scheme and policy bumps by Conventional Commits', async () => {
    const forked = await Effect.runPromise(testLoop(continuousRelease, script({})))

    expect(outputOf(forked.result)).toMatchObject({ status: 'published', tag: 'v1.0.0' })

    // The shipped default bumps by Outcome: no Task says feature, so a patch.
    const shipped = await Effect.runPromise(testLoop(loops.release, script({})))

    expect(outputOf(shipped.result)).toMatchObject({ status: 'published', tag: 'v0.13.3' })
  })

  it('calendar releases: a fork whose default scheme is CalVer cuts the first version of the month', async () => {
    const run = await Effect.runPromise(
      testLoop(calendarRelease, script({}, { versions: { 'cut/version': { revision: 'gated-1', next: {} } } }))
    )

    expect(outputOf(run.result)).toMatchObject({
      status: 'published',
      tag: expect.stringMatching(/^\d{4}\.\d{2}\.0$/u)
    })
  })
})

describe('composing a release flow of your own from the shipped Release', () => {
  it("a Team's own Version Scheme, given as a Layer, picks the version its name names", async () => {
    const run = await Effect.runPromise(
      testLoop(releaseOnZeroVer, script({ scheme: 'zerover', bumpPolicy: 'conventional-commits' }))
    )

    expect(outputOf(run.result)).toMatchObject({ status: 'published', tag: 'v0.14.0' })

    const shipped = await Effect.runPromise(
      testLoop(loops.release, script({ scheme: 'semver-tags', bumpPolicy: 'conventional-commits' }))
    )

    expect(outputOf(shipped.result)).toMatchObject({ status: 'published', tag: 'v1.0.0' })
  })

  it('a fork that replaces cut with a Layer tags what the repository script says, and keeps every other Step', async () => {
    const run = await Effect.runPromise(
      testLoop(
        releaseFromScript,
        script(
          {},
          {
            commands: {
              'cut/next-version': {
                status: 'exited',
                exitCode: 0,
                lastLine: '2026.48.1',
                outputTail: '2026.48.1',
                durationMs: 5
              }
            }
          }
        )
      )
    )

    expect(outputOf(run.result)).toMatchObject({ status: 'published', tag: '2026.48.1' })
    expect(run.steps.map(step => step.name)).toEqual(
      expect.arrayContaining([
        'gate/verify',
        'cut/tags',
        'cut/next-version',
        'cut/contents',
        'notes/draft',
        'approve/ask',
        'publish/tag'
      ])
    )
  })

  it("a Loop of a Team's own calls Release's Steps with one of its own between approve and publish", async () => {
    const smoke = (exitCode: number) => ({
      commands: { smoke: { status: 'exited' as const, exitCode, lastLine: '', outputTail: '', durationMs: 5 } }
    })

    const passed = await Effect.runPromise(testLoop(smokeTestedRelease, script({ bump: 'minor' }, smoke(0))))

    expect(outputOf(passed.result)).toEqual({ status: 'published', tag: 'v0.14.0' })

    released.length = 0

    const failed = await Effect.runPromise(testLoop(smokeTestedRelease, script({ bump: 'minor' }, smoke(1))))

    expect(outputOf(failed.result)).toEqual({ status: 'smoke_failed', tag: 'v0.14.0' })
    expect(released).toEqual([])
  })

  it('the Release Loop reports a failed image build as not_deployed, and deploys with the built digests otherwise', async () => {
    const commit = 'b'.repeat(40)

    const digests = {
      'linux/amd64': { api: `sha256:${'1'.repeat(64)}` },
      'linux/arm64': { api: `sha256:${'2'.repeat(64)}` }
    }

    const deployInput = { tag: 'v1.4.0', target: 'production' }

    const context = {
      releaseTrigger: { trigger: 'manual' as const, layer: 'team' as const },
      repository: {
        repoBinding: { id: 'repo-1', provider: 'gitlab' as const, host: 'code.example', owner: 'acme', name: 'app' },
        defaultBranch: 'main'
      }
    }

    const failedBuild = await Effect.runPromise(
      testLoop(loops.deploy, {
        context,
        input: deployInput,
        releaseBuilds: {
          'built/release-digests': {
            platforms: ['linux/amd64', 'linux/arm64'],
            tagCommit: commit,
            release: { commit },
            digests: {}
          }
        },
        commands: {
          'built/build:linux/amd64': {
            status: 'exited',
            exitCode: 0,
            lastLine: 'pushed amd64',
            outputTail: 'pushed amd64',
            durationMs: 100
          },
          'built/build:linux/arm64': {
            status: 'exited',
            exitCode: 1,
            lastLine: 'linker error',
            outputTail: 'linker error',
            durationMs: 100
          }
        }
      })
    )

    const failedOutput = outputOf(failedBuild.result)

    expect(failedOutput).toMatchObject({
      status: 'not_deployed',
      reason: expect.stringMatching(/linux\/arm64.*linker error/su)
    })

    const releaseReportsFailure = await Effect.runPromise(
      testLoop(loops.release, {
        ...script({}),
        input: { deploy: true, deployTarget: 'production' },
        children: {
          'deploy/deploy': {
            status: failedOutput.status,
            reason: failedOutput.reason,
            tag: failedOutput.tag,
            target: failedOutput.target
          }
        }
      })
    )

    expect(outputOf(releaseReportsFailure.result)).toMatchObject({
      status: 'not_deployed',
      reason: expect.stringMatching(/linux\/arm64.*linker error/su)
    })

    const builtAndDeployed = await Effect.runPromise(
      testLoop(loops.deploy, {
        input: deployInput,
        context,
        releaseBuilds: {
          'built/release-digests': {
            platforms: ['linux/amd64', 'linux/arm64'],
            tagCommit: commit,
            release: { commit },
            digests: {}
          },
          'built/release-digests:built': {
            platforms: ['linux/amd64', 'linux/arm64'],
            tagCommit: commit,
            release: { commit },
            digests
          }
        },
        commands: {
          'built/build:linux/amd64': {
            status: 'exited',
            exitCode: 0,
            lastLine: 'pushed amd64',
            outputTail: 'pushed amd64',
            durationMs: 100
          },
          'built/build:linux/arm64': {
            status: 'exited',
            exitCode: 0,
            lastLine: 'pushed arm64',
            outputTail: 'pushed arm64',
            durationMs: 100
          },
          'run/command': {
            status: 'exited',
            exitCode: 0,
            lastLine: 'kitman-deploy: deployed v1.4.0',
            outputTail: 'kitman-deploy: deployed v1.4.0',
            durationMs: 100
          }
        }
      })
    )

    expect(outputOf(builtAndDeployed.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0' })
    expect(builtAndDeployed.commandLaunches.find(launch => launch.run === 'deploy')?.digests).toEqual(digests)
  })
})

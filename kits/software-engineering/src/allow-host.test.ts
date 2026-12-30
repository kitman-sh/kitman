import { repositoryKeyPath, evaluateRepositoryConfig } from '@kitman-sh/sdk/repository/evaluate'
import { type ProfileChange, scriptedFailure, testLoop } from '@kitman-sh/sdk/loop'
import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import allowHost, { configAllowing } from './allow-host'

const input = {
  host: 'api.example.com',
  reason: 'The integration tests fetch @fixtures from `api`',
  askedByRunId: 'run-asking',
  approvedBy: 'Ana [Admin](https://evil.example.com)',
  repoBindingId: 'repo-1'
}

const added = { path: 'network["api.example.com"]', change: 'added' } as const

const changing = (
  changed: ProfileChange['changed'],
  files: readonly string[] = ['kitman.config.ts'],
  config = 'kitman.config.ts'
): ProfileChange => ({
  base: 'a'.repeat(40),
  head: 'b'.repeat(40),
  changed,
  files: [...files],
  config
})

/** Runs the Loop on a change that a Runner reads as `checked`, with what its forge was asked to open. */
const proposing = (
  checked: ProfileChange | ReturnType<typeof scriptedFailure>,
  given = input,
  binding: { readonly pathPrefix?: string } = {}
) =>
  Effect.gen(function* () {
    const requests: { readonly title: string; readonly body: string }[] = []

    const run = yield* testLoop(allowHost, {
      input: given,
      context: {
        repository: {
          repoBinding: { id: 'repo-1', provider: 'github', host: 'github.com', owner: 'acme', name: 'app', ...binding },
          defaultBranch: 'main'
        },
        branch: 'kitman/run/run-1',
        baseBranch: undefined
      },
      outputs: { edited: { summary: 'Added it' } },
      profileChanges: { checked },
      activities: {
        changeRequest: {
          run: request =>
            Effect.sync(() => {
              requests.push(request)

              return { id: 'cr-1', number: '1', url: 'https://code.example/pull/1' }
            })
        }
      }
    })

    return { run, requests }
  })

/** The reason the person is told as the Run drops its branch, once no ChangeRequest was opened. */
const refused = (checked: Parameters<typeof proposing>[0]) =>
  Effect.gen(function* () {
    const { run, requests } = yield* proposing(checked)
    const [dropped, ...others] = run.hostRequests

    expect(requests).toEqual([])
    expect(others).toEqual([])
    expect(run.steps.map(({ name }) => name)).toEqual(['edited', 'checked', 'discarded'])
    expect(dropped).toMatchObject({ step: 'discarded', kind: 'discard_branch' })

    const { reason } = Exit.isSuccess(run.result) ? run.result.value : { reason: undefined }

    expect(run.result).toEqual(Exit.succeed({ status: 'refused', reason: expect.any(String) }))
    expect(dropped?.request).toEqual({ reason })

    return reason
  })

describe('allow-host', () => {
  it('opens a ChangeRequest that adds the host, with no Question asked and no Build started', () =>
    Effect.gen(function* () {
      const { run, requests } = yield* proposing(changing([added]))

      expect(run.result).toMatchObject(Exit.succeed({ status: 'opened', changeRequest: { id: 'cr-1' } }))
      expect(run.steps.map(({ name }) => name)).toEqual(['edited', 'checked', 'opened/change-request'])
      expect(run.profileChangeLaunches).toEqual([
        { step: 'checked', base: 'origin/main', head: 'origin/kitman/run/run-1' }
      ])
      expect(run.questions).toEqual([])
      expect(run.childLaunches).toEqual([])
      expect(run.hostRequests.map(({ kind }) => kind)).toEqual(['change_request'])
      expect(requests).toHaveLength(1)
      expect(requests[0]?.title).toBe('Allow api.example.com in kitman.config.ts')
    }).pipe(Effect.runPromise))

  it('names the host, the reason, the asking Run and who approved it, as code that mentions nobody', () =>
    Effect.gen(function* () {
      const { requests } = yield* proposing(changing([added]))
      const body = requests[0]?.body

      expect(body).toContain('Adds `api.example.com` to `network`')
      expect(body).toContain("**Reason:** `The integration tests fetch @fixtures from 'api'`")
      expect(body).toContain('**Asked for by Run:** `run-asking`')
      expect(body).toContain('**Allowed by:** `Ana [Admin](https://evil.example.com)`')
      expect(body).toContain('a person approves it, also in a full-auto Team')
    }).pipe(Effect.runPromise))

  it('gives its one agent the host and the whole file for a repository without one, and not the reason another agent wrote', () =>
    Effect.gen(function* () {
      const { run } = yield* proposing(changing([added]))
      const [launch, ...others] = run.agentLaunches

      expect(others).toEqual([])
      expect(launch).toMatchObject({ step: 'edited', agent: 'implementer' })
      expect(launch?.prompt).toContain(configAllowing('api.example.com'))
      expect(launch?.prompt).toContain("run `kitman verify list --json` in the repository's root")
      expect(launch?.prompt).not.toContain('workingDirectory')
      expect(launch?.prompt).toContain('never replace a file that exports `defineKit`')
      expect(launch?.prompt).toContain('kitman validate')
      expect(launch?.prompt).not.toContain('integration tests')
    }).pipe(Effect.runPromise))

  it("points its agent at the repository's path prefix, and at that package's tasks alone", () =>
    Effect.gen(function* () {
      const { run } = yield* proposing(changing([added]), input, { pathPrefix: 'apps/web' })
      const prompt = run.agentLaunches[0]?.prompt

      expect(prompt).toContain('the one in `apps/web`, else in the closest directory above it')
      expect(prompt).toContain('run `kitman verify list --json` in `apps/web`')
      expect(prompt).toContain('whose `workingDirectory` is not `apps/web`')
    }).pipe(Effect.runPromise))

  it('refuses a change that also edits a check, and names the check', () =>
    Effect.gen(function* () {
      const reason = yield* refused(changing([added, { path: 'checks.unit', change: 'changed' }]))

      expect(reason).toContain('changes checks.unit')
      expect(reason).not.toContain('does not add')
    }).pipe(Effect.runPromise))

  it.each([
    ['another host', changing([added, { path: 'network["evil.example.com"]', change: 'added' }]), 'evil.example.com'],
    ['the host taken away', changing([{ ...added, change: 'removed' }]), 'removes network["api.example.com"]'],
    ['no host', changing([], []), 'does not add api.example.com to network'],
    ['another file', changing([added], ['kitman.config.ts', 'src/kitman.config.ts.bak']), 'src/kitman.config.ts.bak'],
    [
      'a config the Profile is not read from',
      changing([added], ['apps/web/kitman.config.ts', 'kitman.config.ts']),
      'changes the files apps/web/kitman.config.ts'
    ],
    [
      "a Kit's config replaced",
      { ...changing([added]), kitConfig: 'kitman.config.ts' },
      'kitman.config.ts declares a Kit, so the repository has no config there that can list hosts'
    ],
    [
      "nothing, where a Kit's config is in the way",
      { ...changing([], []), kitConfig: 'kitman.config.ts' },
      'kitman.config.ts declares a Kit'
    ],
    ['a config nobody can read', scriptedFailure('kitman.config.ts does not evaluate'), 'does not evaluate']
  ] as const)('refuses a change with %s', (_what, checked, named) =>
    Effect.gen(function* () {
      expect(yield* refused(checked)).toContain(named)
    }).pipe(Effect.runPromise)
  )

  it('takes the host in a nested config, and one whose path needs no quotes', () =>
    Effect.gen(function* () {
      const nested = yield* proposing(changing([added], ['apps/web/kitman.config.ts'], 'apps/web/kitman.config.ts'))

      const local = yield* proposing(
        changing([{ path: repositoryKeyPath(['network', 'localhost']), change: 'added' }]),
        {
          ...input,
          host: 'localhost'
        }
      )

      expect([nested, local].map(({ requests }) => requests.length)).toEqual([1, 1])
    }).pipe(Effect.runPromise))

  it('has a repository without a config given one whose Profile holds only the host', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'allow-host-' })

      yield* fs.writeFileString(path.join(root, 'kitman.config.ts'), configAllowing('*.example.com:8443'))

      expect(yield* evaluateRepositoryConfig(root, 'kitman.config.ts')).toEqual({ network: ['*.example.com:8443'] })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))
})

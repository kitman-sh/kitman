import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it, vi } from '@effect/vitest'
import type {
  ForgeTransferPurpose,
  FurtherRepository,
  HeldRepository,
  VerificationWorkUnit,
  WorkUnitOutcome
} from '@kitman/core'
import { decodeJsonString, encodeUnknownJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Result from 'effect/Result'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the forge real git talks to is a real TLS server
import { createServer } from 'node:https'
import { runCheckouts } from './agent-step-executor'
import { runCommand } from './command'
import type { CommandRepositories } from './command-repositories'
import { originLostAfter, withoutRetryWaits } from './contended-reference.test-support'
import { listening, portOf } from './half-close.test-support'
import { verificationExecutor } from './verification-executor'

const forgeTls = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-command-forge-tls-' })

  yield* runCommand('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=127.0.0.1',
    '-keyout',
    `${dir}/key.pem`,
    '-out',
    `${dir}/cert.pem`
  ])

  return { key: yield* fs.readFileString(`${dir}/key.pem`), cert: yield* fs.readFileString(`${dir}/cert.pem`) }
})

const basic = (username: string, password: string) =>
  `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`

/** A forge over HTTPS that refuses each git request and records what it was asked for, and with which credentials. */
const recordingForge = Effect.gen(function* () {
  const requests: { readonly path: string; readonly authorization: string | undefined }[] = []

  const server = yield* listening(
    createServer(yield* forgeTls, (request, response) => {
      requests.push({ path: request.url ?? '', authorization: request.headers.authorization })
      response.writeHead(403).end()
    })
  )

  return { host: `127.0.0.1:${yield* portOf(server)}`, requests }
})

type Config = {
  readonly commands: Readonly<Record<string, string>>
  readonly checks?: Readonly<Record<string, string>>
  readonly repositories?: readonly FurtherRepository[]
}

/**
 * An origin whose `main` has `config` as its `kitman.config.ts` and the tag `v1`, and whose `proposed` is a commit
 * ahead of it with the tag `v2-rc` and, where given, the config `proposed`. Both have `files`.
 */
const originOf = (config: Config, proposed: Config = config, files: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const seed = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-repositories-seed-' })
    const origin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-repositories-origin-' })

    const git = (...args: string[]) =>
      runCommand('git', ['-C', seed, '-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', ...args])

    const configured = (given: Config) =>
      fs.writeFileString(
        `${seed}/kitman.config.ts`,
        `import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository(${encodeUnknownJsonStringSync(given)})\n`
      )

    yield* git('init', '--quiet', '--initial-branch', 'main')
    yield* configured(config)
    yield* Effect.forEach(Object.entries(files), ([name, content]) => fs.writeFileString(`${seed}/${name}`, content))
    yield* git('add', '--all')
    yield* git('commit', '--quiet', '-m', 'main')
    yield* git('tag', 'v1')
    yield* git('checkout', '--quiet', '-b', 'proposed')
    yield* configured(proposed)
    yield* git('add', '--all')
    yield* git('commit', '--quiet', '--allow-empty', '-m', 'proposed')
    yield* git('tag', 'v2-rc')
    yield* runCommand('git', ['clone', '--quiet', '--bare', seed, origin])

    return origin
  })

/** Commits to the `main` of an `originOf` after its tags. */
const aheadOf = (origin: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const clone = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-repositories-ahead-' })

    const git = (...args: string[]) =>
      runCommand('git', ['-C', clone, '-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', ...args])

    yield* runCommand('git', ['clone', '--quiet', '--branch', 'main', origin, clone])

    const mergingFile = (config: string) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(`${clone}/kitman.config.ts`, config)
        yield* git('commit', '--quiet', '--all', '-m', 'ahead')
        yield* git('push', '--quiet', 'origin', 'main')
      })

    return {
      mergingFile,
      merging: (config: Config) =>
        mergingFile(
          `import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository(${encodeUnknownJsonStringSync(config)})\n`
        ),
      revisionOf: (tag: string) => Effect.map(git('rev-parse', `${tag}^{commit}`), commit => commit.trim())
    }
  })

const work = (origin: string, revision: string): VerificationWorkUnit => ({
  kind: 'verification',
  resourceClass: 'compute',
  workspaceId: 'workspace-1',
  id: 'verification-1',
  teamId: 'team-1',
  runId: 'run-1',
  stepKey: 'export',
  lease: {
    leaseOwnerId: 'runner-1',
    runnerReplicaId: 'replica-1',
    leaseId: 'lease-1',
    attempt: 1,
    fencingToken: '1',
    capacitySlot: 'slot-1',
    leaseExpiresAt: '2999-01-01T00:00:00.000Z',
    lastHeartbeatAt: '2999-01-01T00:00:00.000Z'
  },
  repoBinding: {
    id: 'repo-1',
    provider: 'github',
    host: 'github.com',
    owner: 'kitman',
    name: 'demo',
    repositoryUrl: origin,
    defaultTargetBranch: 'main'
  },
  revision,
  checks: []
})

/**
 * Kitman's answers: each listed repository is `provider`'s at `host`, and its token for a purpose is
 * `<name>-<purpose>-<how many were given before>`.
 */
const kitmanOf = (
  { host, provider = 'github' }: { readonly host: string; readonly provider?: 'github' | 'gitlab' },
  refuses?: { readonly hold?: string; readonly access?: string }
) => {
  const listed: (readonly FurtherRepository[])[] = []
  const asked: (readonly [string, ForgeTransferPurpose])[] = []

  const source: CommandRepositories = {
    hold: (_, entries) =>
      Effect.suspend(() => {
        listed.push(entries)

        return refuses?.hold === undefined
          ? Effect.succeed(
              entries.map(({ repository, access }): HeldRepository => {
                const [owner = '', name = ''] = repository.split('/')

                return { repository, access, provider, host, owner, name }
              })
            )
          : Effect.fail(new TestFailure({ message: refuses.hold }))
      }),
    access: (_, repository, purpose) =>
      Effect.suspend(() => {
        const token = `${repository.split('/')[1]}-${purpose}-${asked.filter(([name, of]) => name === repository && of === purpose).length}`
        asked.push([repository, purpose])

        return refuses?.access === undefined
          ? Effect.succeed({ username: provider === 'gitlab' ? 'oauth2' : 'x-access-token', password: token })
          : Effect.fail(new TestFailure({ message: refuses.access }))
      })
  }

  return { source, listed, asked }
}

type Options = {
  readonly source?: CommandRepositories
  readonly revision?: string
  readonly run?: string
  readonly renewEvery?: '50 millis'
  readonly srt?: string
  readonly rootDir?: string
  readonly work?: Partial<VerificationWorkUnit>
}

const executing = (origin: string, options: Options) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const rootDir = options.rootDir ?? (yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-repositories-replica-' }))

    const state = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-repositories-state-' })

    return yield* verificationExecutor({
      rootDir,
      known: () => Effect.succeed([]),
      runsDeployScripts: true,
      ...(options.source === undefined ? undefined : { commandRepositories: options.source }),
      ...(options.renewEvery === undefined ? undefined : { repositoryRenewalEvery: options.renewEvery }),
      ...(options.srt === undefined
        ? undefined
        : {
            sandbox: {
              backend: 'srt' as const,
              srtCommand: ['sh', '-c', 'exit 99'] as const,
              srtStepCommand: ['sh', options.srt] as const,
              apiUrl: 'https://kitman.test',
              runner: {
                workRoot: rootDir,
                bundleCache: state,
                kitmanConfigDir: state,
                authStore: `${state}/auth.json`
              }
            }
          })
    })({
      ...work(origin, options.revision ?? 'origin/main'),
      command: { run: options.run ?? 'export' },
      ...options.work
    })
  })

const pushTo = (repository: string, command = 'export'): FurtherRepository => ({ repository, access: 'push', command })

/** A git call that reaches the test forge, whose certificate no one signed, and fails there. */
const git = (args: string) => `GIT_SSL_NO_VERIFY=1 git ${args} 2>&1; `

const pushed = (url: string) => git(`push ${url} HEAD:refs/heads/main`)

const read = (url: string) => git(`ls-remote ${url}`)

const outputOf = ({ evidence }: Pick<WorkUnitOutcome, 'evidence'>) =>
  evidence?.commanded?.status === 'exited' ? evidence.commanded.outputTail : ''

describe('the further repositories of a command', () => {
  it.live("reaches its named repository with that repository's token, and nothing else on its host with any", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const forge = yield* recordingForge
      const kitman = kitmanOf(forge)
      const at = (name: string) => `https://${forge.host}/acme/${name}.git`

      const origin = yield* originOf({
        commands: {
          export: `${pushed(at('site'))}${read(at('site'))}${read(at('site-private'))}${read(at('other'))}env | grep GIT_CONFIG; stat -c 'mode %a' "$GIT_CONFIG_VALUE_0"; cat "$GIT_CONFIG_VALUE_0"; echo "file $GIT_CONFIG_VALUE_0"`
        },
        repositories: [pushTo('acme/site')]
      })

      const outcome = yield* executing(origin, { source: kitman.source })
      const output = outputOf(outcome)

      expect(kitman.asked).toEqual([['acme/site', 'push']])
      expect(forge.requests).toEqual([
        {
          path: '/acme/site.git/info/refs?service=git-receive-pack',
          authorization: basic('x-access-token', 'site-push-0')
        },
        {
          path: '/acme/site.git/info/refs?service=git-upload-pack',
          authorization: basic('x-access-token', 'site-push-0')
        },
        { path: '/acme/site-private.git/info/refs?service=git-upload-pack', authorization: undefined },
        { path: '/acme/other.git/info/refs?service=git-upload-pack', authorization: undefined }
      ])

      expect(output).toContain('mode 600')
      expect(output).toContain('GIT_CONFIG_KEY_0=include.path')
      expect(output).toContain('extraHeader = Authorization: Basic [REDACTED')
      expect(output).not.toContain(basic('x-access-token', 'site-push-0').slice('Basic '.length))

      const file = /^file (.+)$/mu.exec(output)?.[1] ?? ''

      expect(file).not.toBe('')
      expect(yield* fs.exists(file)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fetches and pushes at GitLab with a token for each, and asks for no push token to read', () =>
    Effect.gen(function* () {
      const forge = yield* recordingForge
      const kitman = kitmanOf({ ...forge, provider: 'gitlab' })
      const at = (name: string) => `https://${forge.host}/acme/${name}.git`

      const origin = yield* originOf({
        commands: { export: `${read(at('site'))}${pushed(at('site'))}${pushed(at('docs'))}true` },
        repositories: [pushTo('acme/site'), { repository: 'acme/docs', access: 'read', command: 'export' }]
      })

      expect((yield* executing(origin, { source: kitman.source })).status).toBe('completed')
      expect(kitman.asked).toEqual([
        ['acme/site', 'fetch'],
        ['acme/site', 'push'],
        ['acme/docs', 'fetch']
      ])
      expect(forge.requests.map(request => request.authorization)).toEqual([
        basic('oauth2', 'site-fetch-0'),
        basic('oauth2', 'site-push-0'),
        basic('oauth2', 'docs-fetch-0')
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("keeps the git configuration of the Runner's own environment", () =>
    Effect.gen(function* () {
      const kitman = kitmanOf({ host: 'github.com' })

      const origin = yield* originOf({
        commands: { export: 'git config --get kitman.mine; git ls-remote --get-url https://github.com/acme/site.git' },
        repositories: [pushTo('acme/site')]
      })

      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.stubEnv('GIT_CONFIG_COUNT', '2')
          vi.stubEnv('GIT_CONFIG_KEY_0', 'kitman.mine')
          vi.stubEnv('GIT_CONFIG_VALUE_0', 'kept')
          vi.stubEnv('GIT_CONFIG_KEY_1', 'url.ssh://git@github.com/.insteadOf')
          vi.stubEnv('GIT_CONFIG_VALUE_1', 'https://github.com/')
        }),
        () => Effect.sync(() => vi.unstubAllEnvs())
      )

      const outcome = yield* executing(origin, { source: kitman.source })

      expect(outputOf(outcome)).toBe('kept\nhttps://github.com/acme/site.git\n')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('refuses an environment its Loop program chose, but for the Deploy Target it names', () =>
    Effect.gen(function* () {
      const kitman = kitmanOf({ host: 'github.com' })

      const origin = yield* originOf({
        commands: { export: 'echo "target $KITMAN_DEPLOY_TARGET"', build: 'echo "with $BASH_ENV"' },
        repositories: [pushTo('acme/site')]
      })

      const given = (run: string, env: Readonly<Record<string, string>>) =>
        executing(origin, { source: kitman.source, work: { command: { run, env } } })

      const refused = yield* given('export', { KITMAN_DEPLOY_TARGET: 'production', BASH_ENV: './mine' })

      expect(refused.status).toBe('failed')
      expect(refused.failureSummary).toContain('BASH_ENV')
      expect(refused.failureSummary).toContain('acme/site')
      expect(refused.failureSummary).not.toContain('KITMAN_DEPLOY_TARGET')
      expect(kitman.listed).toEqual([])

      expect(outputOf(yield* given('export', { KITMAN_DEPLOY_TARGET: 'production' }))).toBe('target production\n')
      expect(outputOf(yield* given('build', { BASH_ENV: './mine' }))).toBe('with ./mine\n')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('gives a sandboxed command references, which only its proxy swaps for the tokens at their host', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-repositories-srt-' })
      const kitman = kitmanOf({ host: 'git.example.test', provider: 'gitlab' })

      // Arguments: --settings <file> --secrets <registry> -- <command...>
      yield* fs.writeFileString(
        `${dir}/srt-step`,
        `cp "$2" ${dir}/settings.json; cp "$4" ${dir}/registry.json; shift 5; exec "$@"\n`
      )

      const origin = yield* originOf({
        commands: { export: 'cat "$GIT_CONFIG_VALUE_0"' },
        repositories: [pushTo('acme/site')]
      })

      const outcome = yield* executing(origin, { source: kitman.source, srt: `${dir}/srt-step` })
      const output = outputOf(outcome)
      const headers = [...output.matchAll(/Authorization: (Basic \S+)/gu)].map(([, header]) => header)

      expect(headers).toEqual([
        basic('oauth2', 'secret://repository/1-push'),
        basic('oauth2', 'secret://repository/0-fetch')
      ])
      expect(output).not.toContain('site-push')
      expect(yield* Effect.flatMap(fs.readFileString(`${dir}/registry.json`), decodeJsonString)).toEqual({
        'secret://repository/0-fetch': { value: 'site-fetch-0', hosts: ['git.example.test'] },
        'secret://repository/1-push': { value: 'site-push-0', hosts: ['git.example.test'] }
      })
      expect(yield* fs.readFileString(`${dir}/settings.json`)).toContain('git.example.test')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails before the command starts, naming the repository, when Kitman gives no access to it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-repositories-ran-' })

      const origin = yield* originOf({
        commands: { export: `touch ${dir}/ran` },
        repositories: [pushTo('acme/site')]
      })

      const reasons = [
        kitmanOf({ host: 'gitlab.com' }, { hold: 'acme/site is not bound in this Workspace' }),
        kitmanOf({ host: 'gitlab.com' }, { access: 'the forge did not answer' })
      ]

      for (const { source } of reasons) {
        const outcome = yield* executing(origin, { source })

        expect(outcome.status).toBe('failed')
        expect(outcome.failureSummary).toMatch(/^export could not be set up to run: .*acme\/site/u)
      }

      expect((yield* executing(origin, {})).failureSummary).toContain('acme/site')
      expect(yield* fs.exists(`${dir}/ran`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails at a revision that is not merged to the base branch, asking Kitman for nothing', () =>
    Effect.gen(function* () {
      const kitman = kitmanOf({ host: 'github.com' })
      const origin = yield* originOf({ commands: { export: 'true' }, repositories: [pushTo('acme/site')] })
      const outcome = yield* executing(origin, { source: kitman.source, revision: 'origin/proposed' })

      expect(outcome.status).toBe('failed')
      expect(outcome.failureSummary).toContain('acme/site')
      expect(outcome.failureSummary).toContain('not merged')
      expect(kitman.listed).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('takes the list and the command line from the default branch, whatever base the Run was given', () =>
    Effect.gen(function* () {
      const approved = { commands: { export: 'echo approved' }, repositories: [pushTo('acme/site')] }

      const proposed = {
        commands: { export: 'echo proposed' },
        repositories: [pushTo('acme/site'), pushTo('acme/secret')]
      }

      const onProposed = { baseline: 'origin/proposed' }

      const mine = kitmanOf({ host: 'github.com' })
      const origin = yield* originOf(approved, proposed)
      const merged = yield* executing(origin, { source: mine.source, work: onProposed })

      expect(outputOf(merged)).toBe('approved\n')
      expect(mine.listed).toEqual([[pushTo('acme/site')]])

      const theirs = kitmanOf({ host: 'github.com' })

      const unmerged = yield* executing(origin, {
        source: theirs.source,
        revision: 'origin/proposed',
        work: onProposed
      })

      expect(unmerged.failureSummary).toContain('not merged')

      const unapproved = yield* executing(yield* originOf({ commands: { export: 'true' } }, proposed), {
        source: theirs.source,
        work: onProposed
      })

      expect(unapproved.status).toBe('failed')
      expect(unapproved.failureSummary).toContain('acme/site')
      expect(unapproved.failureSummary).toContain('main')
      expect(theirs.listed).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('takes no tag named like the default branch for that branch', () =>
    Effect.gen(function* () {
      const kitman = kitmanOf({ host: 'github.com' })

      const origin = yield* originOf(
        { commands: { export: 'true' } },
        { commands: { export: 'true' }, repositories: [pushTo('acme/site')] }
      )

      yield* runCommand('git', ['-C', origin, 'tag', 'origin/main', 'proposed'])

      const outcome = yield* executing(origin, { source: kitman.source, revision: 'origin/main' })

      expect(outcome.status).toBe('failed')
      expect(outcome.failureSummary).toContain('acme/site')
      expect(kitman.listed).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('runs in a checkout that holds nothing an earlier verification left', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const kitman = kitmanOf({ host: 'github.com' })
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-repositories-seeded-' })
      const left = 'cat node_modules/left 2>/dev/null || echo clean'

      const config = {
        commands: { export: left, build: left, deploy: `echo "kitman-deploy: deployed $(${left})"` },
        repositories: [pushTo('acme/site'), pushTo('acme/site', 'deploy')]
      }

      const origin = yield* originOf(config, config, { 'bun.lock': 'locked\n' })

      const { repoBinding } = work(origin, 'origin/main')
      const checkouts = runCheckouts(rootDir)
      const earlier = yield* checkouts.checkout({ runId: 'run-0', id: 'earlier' }, repoBinding)
      yield* fs.makeDirectory(`${earlier}/node_modules`)
      yield* fs.writeFileString(`${earlier}/node_modules/left`, 'planted\n')

      // False where the filesystem has no copy-on-write, and no checkout is seeded.
      const seeds = yield* checkouts.warmBases.saveBase({
        repoBindingId: repoBinding.id,
        worktree: earlier,
        trunk: 'refs/remotes/origin/main'
      })

      const running = (run: string) => executing(origin, { source: kitman.source, rootDir, run })

      expect(outputOf(yield* running('build'))).toBe(seeds ? 'planted\n' : 'clean\n')
      expect(outputOf(yield* running('export'))).toBe('clean\n')

      const { command: _command, ...deploying } = work(origin, 'origin/main')

      const deployed = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        runsDeployScripts: true,
        commandRepositories: kitman.source
      })({ ...deploying, deploy: { tag: 'v1', runsScript: true } })

      expect(deployed.evidence?.deployed?.detail).toBe('clean v1')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('gives another command and a check of the same repository none', () =>
    Effect.gen(function* () {
      const kitman = kitmanOf({ host: 'github.com' })
      const printed = 'echo "count [$GIT_CONFIG_COUNT]"'

      const origin = yield* originOf({
        commands: { export: 'true', build: printed },
        checks: { test: printed },
        repositories: [pushTo('acme/site')]
      })

      const built = yield* executing(origin, { source: kitman.source, run: 'build' })
      const { command: _command, ...checking } = work(origin, 'origin/main')

      const checked = yield* Effect.gen(function* () {
        const rootDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
          prefix: 'kitman-repositories-checks-'
        })

        return yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          resolveChecks: (_, profile) => Effect.succeed({ checks: profile?.checks ?? [] }),
          commandRepositories: kitman.source
        })(checking)
      })

      expect(outputOf(built)).toBe('count []\n')
      expect(checked.evidence?.head.checks).toMatchObject([
        { name: 'test', status: 'passed', outputTail: expect.stringContaining('count []') }
      ])
      expect([kitman.listed, kitman.asked]).toEqual([[], []])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('renews the tokens while the command runs, and hides every one of them in its output', () =>
    Effect.gen(function* () {
      const kitman = kitmanOf({ host: 'github.com' })

      // Any later token will do: each is there for a moment only, which a busy machine misses.
      const origin = yield* originOf({
        commands: {
          export: `first="$(cat "$GIT_CONFIG_VALUE_0")"; for _ in $(seq 500); do now="$(cat "$GIT_CONFIG_VALUE_0")"; [ "$now" != "$first" ] && echo "$first" && echo "$now" && exit 0; sleep 0.02; done; exit 1`
        },
        repositories: [pushTo('acme/site')]
      })

      const outcome = yield* executing(origin, { source: kitman.source, renewEvery: '50 millis' })

      const tokens = kitman.asked.map((_, index) =>
        basic('x-access-token', `site-push-${index}`).slice('Basic '.length)
      )

      expect(outcome.evidence?.commanded).toMatchObject({ status: 'exited', exitCode: 0 })
      expect(outputOf(outcome).split('extraHeader = Authorization: Basic [REDACTED')).toHaveLength(3)
      expect(tokens.length).toBeGreaterThan(1)
      expect(tokens.filter(token => outputOf(outcome).includes(token))).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('gives a `deploy` Step those of the deploy command, and fails it before it starts without them', () =>
    Effect.gen(function* () {
      const forge = yield* recordingForge
      const kitman = kitmanOf(forge)
      const deploying = { deploy: { tag: 'v1', runsScript: true } } as const

      const origin = yield* originOf({
        commands: {
          deploy: `${pushed(`https://${forge.host}/acme/site.git`)}echo "kitman-deploy: deployed $(tail -n1 "$GIT_CONFIG_VALUE_0")"; true`
        },
        repositories: [pushTo('acme/site', 'deploy')]
      })

      const { command: _command, ...deployWork } = { ...work(origin, 'origin/main'), ...deploying }

      const deploy = (source: CommandRepositories) =>
        Effect.gen(function* () {
          const rootDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
            prefix: 'kitman-repositories-deploy-'
          })

          return yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            runsDeployScripts: true,
            commandRepositories: source
          })(deployWork)
        })

      const deployed = yield* deploy(kitman.source)

      expect(deployed.evidence?.deployed).toMatchObject({ status: 'deployed' })
      expect(deployed.evidence?.deployed?.detail).not.toContain(
        basic('x-access-token', 'site-push-0').slice('Basic '.length)
      )
      expect(forge.requests.map(request => request.authorization)).toEqual([basic('x-access-token', 'site-push-0')])

      const refused = yield* deploy(kitmanOf(forge, { access: 'no token' }).source)

      expect(refused).toMatchObject({ status: 'failed', failureSummary: expect.stringContaining('acme/site') })
      expect(forge.requests).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live(
    'refuses the deploy command of a `command` Step them for a tag that is not merged to the default branch',
    () =>
      Effect.gen(function* () {
        const kitman = kitmanOf({ host: 'github.com' })
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-repositories-tagged-' })

        const listed = yield* originOf({
          commands: { deploy: `touch ${dir}/ran; echo tags` },
          repositories: [pushTo('acme/site', 'deploy')]
        })

        const unlisted = yield* originOf({ commands: { deploy: 'echo tags' } })

        const deploy = (origin: string, ...args: readonly string[]) =>
          executing(origin, {
            source: kitman.source,
            work: { command: { run: 'deploy', args, env: { KITMAN_DEPLOY_TARGET: 'production' } } }
          })

        for (const args of [['v2-rc'], ['v1', 'v2-rc'], ['unknown'], ['proposed']]) {
          const refused = yield* deploy(listed, ...args)

          expect(refused.status).toBe('failed')
          expect(refused.failureSummary).toMatch(/^deploy could not be set up to run: .*acme\/site.*not merged/u)
          expect(refused.failureSummary).toContain(args.at(-1))
        }

        expect(kitman.listed).toEqual([])
        expect(yield* fs.exists(`${dir}/ran`)).toBe(false)
        expect(outputOf(yield* deploy(listed, 'v1'))).toBe('tags v1\n')
        expect(kitman.listed).toEqual([[pushTo('acme/site', 'deploy')]])
        expect(outputOf(yield* deploy(unlisted, 'v2-rc'))).toBe('tags v2-rc\n')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('refuses a `deploy` Step them for a tag, a base or a list that is not merged to the default branch', () =>
    Effect.gen(function* () {
      const kitman = kitmanOf({ host: 'github.com' })
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-repositories-deployed-' })
      const listing = { commands: { deploy: `touch ${dir}/ran` }, repositories: [pushTo('acme/site', 'deploy')] }

      const deploy = (origin: string, tag: string, revision: string, previousTag?: string) =>
        Effect.gen(function* () {
          const { command: _command, ...unit } = work(origin, revision)

          return yield* verificationExecutor({
            rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-repositories-deploy-' }),
            known: () => Effect.succeed([]),
            runsDeployScripts: true,
            commandRepositories: kitman.source
          })({
            ...unit,
            deploy: { tag, runsScript: true, ...(previousTag === undefined ? undefined : { previousTag }) }
          })
        })

      const listed = yield* originOf(listing)
      const unlisted = yield* originOf({ commands: { deploy: 'true' } }, listing)

      for (const refused of [
        yield* deploy(listed, 'v2-rc', 'origin/main'),
        yield* deploy(listed, 'v1', 'origin/main', 'v2-rc'),
        yield* deploy(listed, 'unknown', 'origin/main'),
        yield* deploy(listed, 'v1', 'origin/proposed'),
        yield* deploy(unlisted, 'v1', 'origin/proposed')
      ]) {
        expect(refused.status).toBe('failed')
        expect(refused.failureSummary).toMatch(/^deploy did not start: .*acme\/site/u)
      }

      expect(kitman.listed).toEqual([])
      expect(yield* fs.exists(`${dir}/ran`)).toBe(false)
      expect((yield* deploy(listed, 'v1', 'origin/main')).evidence?.deployed).toMatchObject({ status: 'deployed' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('runs a released deploy as its tag has it, with only what the default branch still allows it', () =>
    Effect.gen(function* () {
      const kitman = kitmanOf({ host: 'github.com' })
      const listed = [pushTo('acme/site', 'deploy')]
      const origin = yield* originOf({ commands: { deploy: 'echo the script of' }, repositories: listed })
      const { merging, revisionOf } = yield* aheadOf(origin)
      const v1 = { tag: 'v1', revision: yield* revisionOf('v1') }

      const deploy = executing(origin, {
        source: kitman.source,
        work: { command: { run: 'deploy', args: ['v1'], released: { deployed: v1, script: v1 } } }
      })

      yield* merging({
        commands: { deploy: 'echo changed' },
        repositories: [...listed, pushTo('acme/other', 'deploy')]
      })

      expect(outputOf(yield* deploy)).toBe('the script of v1\n')
      expect(kitman.listed).toEqual([listed])

      yield* merging({
        commands: { deploy: 'echo changed' },
        repositories: [{ repository: 'acme/site', access: 'read', command: 'deploy' }]
      })

      expect(yield* deploy).toMatchObject({
        status: 'failed',
        failureClass: 'DeployRefused',
        failureSummary: expect.stringContaining('acme/site')
      })
      expect(kitman.listed).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  for (const step of ['deploy', 'command'] as const)
    it.live(`refuses a released deploy by a ${step} Step what the default branch withdrew or never merged`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const kitman = kitmanOf({ host: 'github.com' })
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-repositories-withdrawn-' })
        const command = `touch ${dir}/ran`
        const origin = yield* originOf({ commands: { deploy: command }, repositories: [pushTo('acme/site', 'deploy')] })
        const { merging, mergingFile, revisionOf } = yield* aheadOf(origin)

        const deploy = (tag: string) =>
          Effect.gen(function* () {
            const at = { tag, revision: yield* revisionOf(tag) }
            const released = { deployed: at, script: at }
            const { command: _command, ...unit } = work(origin, 'origin/main')

            return yield* verificationExecutor({
              rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-repositories-withdrawn-replica-' }),
              known: () => Effect.succeed([]),
              runsDeployScripts: true,
              commandRepositories: kitman.source
            })({
              ...unit,
              ...(step === 'deploy'
                ? { deploy: { tag, runsScript: true as const, released } }
                : { command: { run: 'deploy', args: [tag], released } })
            })
          })

        const refusedFor = (reason: string) => ({
          status: 'failed',
          failureClass: 'DeployRefused',
          failureSummary: expect.stringContaining(reason)
        })

        expect(yield* deploy('v2-rc')).toMatchObject(refusedFor('not merged there'))

        yield* merging({ commands: { deploy: command } })
        expect(yield* deploy('v1')).toMatchObject(refusedFor('acme/site (push)'))

        yield* merging({ commands: { build: 'true' } })
        expect(yield* deploy('v1')).toMatchObject(refusedFor('acme/site (push)'))

        yield* mergingFile("throw new Error('no such preset')\nexport default {}\n")
        expect(yield* deploy('v1')).toMatchObject(refusedFor('no such preset'))

        expect(kitman.listed).toEqual([])
        expect(yield* fs.exists(`${dir}/ran`)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
})

describe('a command or deploy whose repository can no longer be fetched as it is set up', () => {
  const setUps = [
    { step: 'command', released: false },
    { step: 'command', released: true },
    { step: 'deploy', released: false },
    { step: 'deploy', released: true }
  ] as const

  /** Sets up a deploy in replicas that have cloned its origin, each of whose connections drop after some reads. */
  const settingUp = ({ step, released }: (typeof setUps)[number]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const ran = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-lost-origin-' })}/ran`

      const origin = yield* originOf({
        commands: { deploy: `touch ${ran}` },
        repositories: [pushTo('acme/site', 'deploy')]
      })

      const at = { tag: 'v1', revision: yield* (yield* aheadOf(origin)).revisionOf('v1') }
      const releasing = released ? { released: { deployed: at, script: at } } : undefined

      const servedOnly = (served: number) =>
        Effect.gen(function* () {
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-lost-origin-replica-' })
          const { command: _command, ...unit } = work(origin, 'origin/main')
          const { reads } = yield* originLostAfter(yield* runCheckouts(rootDir).clone(unit.repoBinding), served)

          const executed = yield* Effect.result(
            verificationExecutor({
              rootDir,
              known: () => Effect.succeed([]),
              runsDeployScripts: true,
              commandRepositories: kitmanOf({ host: 'github.com' }).source
            })({
              ...unit,
              ...(step === 'deploy'
                ? { deploy: { tag: 'v1', runsScript: true as const, ...releasing } }
                : { command: { run: 'deploy', args: ['v1'], ...releasing } })
            })
          )

          return { executed, reads: yield* reads }
        })

      const whole = yield* servedOnly(Infinity)

      expect(Result.isSuccess(whole.executed) && whole.executed.success.status).toBe('completed')
      yield* fs.remove(ran)

      // The last fetch of a released deploy may be lost: its checkout starts from the released commit the clone holds.
      const needed = released ? whole.reads - 1 : whole.reads

      expect(needed).toBeGreaterThan(1)

      const lost = yield* Effect.forEach(
        Array.from({ length: needed }, (_, served) => served),
        servedOnly,
        { concurrency: 'unbounded' }
      )

      for (const { executed } of lost)
        expect(Result.isFailure(executed) ? executed.failure : executed.success).toMatchObject({
          name: 'ForgeUnreachable',
          message: expect.stringContaining('hung up unexpectedly')
        })

      expect(yield* fs.exists(ran)).toBe(false)
    })

  it.live(
    'is left for Kitman to offer again, having run nothing, whichever of its fetches is lost',
    () =>
      Effect.forEach(setUps, settingUp, { concurrency: 'unbounded', discard: true }).pipe(
        withoutRetryWaits,
        Effect.scoped,
        Effect.provide(BunServices.layer)
      ),
    120_000
  )
})

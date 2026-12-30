import { describe, expect, it } from '@effect/vitest'
import { type AgentEvent, type AgentStepWorkUnit, type ProfileConstraints, type ProjectPlatform } from '@kitman/core'
import { TestFailure } from '@kitman/core/test-failure'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Queue from 'effect/Queue'
import { runCheckouts } from './agent-step-executor'
import { runCommand } from './command'
import { withoutRetryWaits } from './contended-reference.test-support'
import {
  agentStepExecutor,
  committed,
  flakyHttpForge,
  forge,
  KitmanAnswer,
  LeaseFault,
  repositoryConfig,
  services,
  submitted,
  work
} from './agent-step-executor.test-support'

describe("an agent Step's web search from the base branch's Repository Profile", () => {
  /** Runs one Step and returns what was blocked for its agent, and what its Transcript says of web search. */
  const policiesOfStep = (
    rootDir: string,
    unit: AgentStepWorkUnit,
    input: Partial<Parameters<typeof agentStepExecutor>[0]> = {}
  ) =>
    Effect.gen(function* () {
      const started: AgentStepWorkUnit['policies'][] = []
      const said: AgentEvent[] = []

      const outcome = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        transcripts: (_work, entries) =>
          Effect.sync(
            () => void said.push(...entries.flatMap(({ event }) => (event.kind === 'no_web_search' ? [event] : [])))
          ),
        runAgent: hosted =>
          Effect.sync(() => {
            started.push(hosted.policies)

            return { status: 'finished' as const }
          }),
        ...input
      })(unit)

      return { outcome, started, said }
    })

  const blocking = { 'kitman.config.ts': repositoryConfig("{ sandbox: { webSearch: 'blocked' } }") }

  const replica = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return { origin: yield* forge, rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' }) }
  })

  it.live.each(['write', 'read', 'none'] as const)(
    "blocks web search for a Step with checkout %s when the base branch's file does",
    checkout =>
      Effect.gen(function* () {
        const { origin, rootDir } = yield* replica

        yield* committed(origin, 'main', blocking)

        const { started } = yield* policiesOfStep(rootDir, work(origin, { checkout, baseline: 'origin/main' }))

        expect(started).toEqual([{ webSearch: { level: 'repository' } }])
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live.each(['write', 'none'] as const)(
    "blocks subscription logins for a Step with checkout %s when the base branch's file does, and tells Kitman once",
    checkout =>
      Effect.gen(function* () {
        const { origin, rootDir } = yield* replica

        yield* committed(origin, 'main', {
          'kitman.config.ts': repositoryConfig("{ sandbox: { subscriptions: 'blocked' } }")
        })

        const told: ProfileConstraints[] = []

        const holdConstraints = (_work: AgentStepWorkUnit, profile: ProfileConstraints) =>
          Effect.sync(() => {
            told.push(profile)

            return { added: [] }
          })

        const unit = work(origin, { checkout, ...(checkout === 'none' ? undefined : { projectPlatform: 'linux' }) })
        const { started } = yield* policiesOfStep(rootDir, unit, { holdConstraints })

        expect(started).toEqual([{ subscriptions: { level: 'repository' } }])
        expect(told).toMatchObject([{ subscriptionsBlocked: true, branch: 'main' }])

        yield* policiesOfStep(rootDir, { ...unit, id: 'known', subscriptionsBlocked: true }, { holdConstraints })

        expect(told).toHaveLength(1)
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live("reads it with the Runner's own access for a Step whose lease reaches no repository", () =>
    Effect.gen(function* () {
      const { origin, rootDir } = yield* replica
      const asked: string[] = []

      yield* committed(origin, 'main', blocking)

      const { started } = yield* policiesOfStep(rootDir, work(origin, { checkout: 'none' }), {
        forgeAccess: () =>
          Effect.fail(new KitmanAnswer({ message: 'No checkout', code: 'capability_denied', status: 403 })),
        repositoryAccess: repoBinding => Effect.sync(() => void asked.push(repoBinding.id))
      })

      expect(new Set(asked)).toEqual(new Set(['repo-1']))
      expect(started).toEqual([{ webSearch: { level: 'repository' } }])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('runs a Step with no checkout, without web search, when its repository cannot be read', () =>
    Effect.gen(function* () {
      const { rootDir } = yield* replica

      const unit = work('/no/such/origin', { checkout: 'none' })

      const { outcome, started } = yield* policiesOfStep(rootDir, {
        ...unit,
        brief: { ...unit.brief, harness: 'claude' }
      })

      expect(outcome.status).toBe('completed')
      expect(started).toEqual([{ webSearch: { level: 'repository' } }])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('claims no block for a Harness without web search when its repository cannot be read', () =>
    Effect.gen(function* () {
      const { rootDir } = yield* replica
      const unit = work('/no/such/origin', { checkout: 'none' })

      const { started, said } = yield* policiesOfStep(rootDir, { ...unit, brief: { ...unit.brief, harness: 'pi' } })

      expect(started).toEqual([undefined])
      expect(said).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live("leaves it to the base branch, whatever the change's own file says", () =>
    Effect.gen(function* () {
      const { origin, rootDir } = yield* replica

      yield* committed(origin, 'kitman/run/run-1', blocking)

      const added = yield* policiesOfStep(rootDir, work(origin, { baseline: 'origin/main' }))

      expect(added.outcome.status).toBe('completed')
      expect(added.started).toEqual([undefined])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('stays blocked when the change takes the block out', () =>
    Effect.gen(function* () {
      const { origin, rootDir } = yield* replica

      yield* committed(origin, 'main', blocking)
      yield* committed(origin, 'kitman/run/run-1', { 'kitman.config.ts': repositoryConfig('{}') })

      const { started } = yield* policiesOfStep(rootDir, work(origin, { baseline: 'origin/main' }))

      expect(started).toEqual([{ webSearch: { level: 'repository' } }])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live.each([
    ['workspace', 'workspace'],
    ['team', 'team'],
    ['run', 'repository'],
    ['agent', 'repository']
  ] as const)("names the higher level when Kitman's %s blocks it too", ([level, named]) =>
    Effect.gen(function* () {
      const { origin, rootDir } = yield* replica

      yield* committed(origin, 'main', blocking)

      const { started } = yield* policiesOfStep(rootDir, work(origin, { policies: { webSearch: { level } } }))

      expect(started).toEqual([{ webSearch: { level: named } }])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('says on the Run that a Harness has no web search of its own to switch off, and only then', () =>
    Effect.gen(function* () {
      const { origin, rootDir } = yield* replica
      const policies = { webSearch: { level: 'team' as const } }

      const saidBy = (harness: string, overrides: Partial<AgentStepWorkUnit>) =>
        Effect.map(
          policiesOfStep(rootDir, work(origin, { ...overrides, brief: { ...work(origin).brief, harness } })),
          ({ said }) => said
        )

      expect(yield* saidBy('pi', { policies })).toEqual([{ kind: 'no_web_search', harness: 'pi', level: 'team' }])
      expect(yield* saidBy('codex', { policies })).toEqual([])
      expect(yield* saidBy('pi', {})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )
})

describe("an agent Step's network from the base branch's Repository Profile", () => {
  /** Runs one Step and returns the hosts its agent was started with. */
  const hostsOfStep = (rootDir: string, unit: AgentStepWorkUnit) =>
    Effect.gen(function* () {
      const started: (readonly string[] | undefined)[] = []

      const outcome = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: started_ =>
          Effect.sync(() => {
            started.push(started_.hosts)

            return { status: 'finished' as const }
          })
      })(unit)

      return { outcome, started }
    })

  it.live('lets the agent reach the hosts its network names, besides those Kitman allows', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      yield* committed(origin, 'main', {
        'kitman.config.ts': repositoryConfig("{ network: ['registry.acme.test', 'Mirror.Acme.test:8443'] }")
      })

      const { started } = yield* hostsOfStep(
        rootDir,
        work(origin, { hosts: ['team.example.test'], baseline: 'origin/main' })
      )

      expect(started).toEqual([['team.example.test', 'registry.acme.test', 'mirror.acme.test:8443']])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live.each(['srt', 'docker', 'host'] as const)(
    'keeps private hosts from the plain ones, and says on the Run where %s ignores them',
    sandbox =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const origin = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const started: (readonly string[] | undefined)[] = []
        const said: AgentEvent[] = []

        yield* committed(origin, 'main', {
          'kitman.config.ts': repositoryConfig(
            "{ network: ['registry.acme.test', { host: 'db.internal', private: true }] }"
          )
        })

        yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          sandbox,
          transcripts: (_work, entries) =>
            Effect.sync(
              () =>
                void said.push(
                  ...entries.flatMap(({ event }) => (event.kind === 'private_hosts_ignored' ? [event] : []))
                )
            ),
          runAgent: hosted =>
            Effect.sync(() => {
              started.push(hosted.hosts)

              return { status: 'finished' as const }
            })
        })(work(origin, { baseline: 'origin/main' }))

        expect(started).toEqual([['registry.acme.test']])
        expect(said).toEqual(
          sandbox === 'host' ? [] : [{ kind: 'private_hosts_ignored', sandbox, hosts: ['db.internal'] }]
        )
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live.each([
    { sandbox: 'vm', network: 'open', said: [{ kind: 'open_network_ignored', sandbox: 'vm' }] },
    { sandbox: 'vm', network: { hosts: ['docs.example'] }, said: [] },
    { sandbox: 'docker', network: 'open', said: [] }
  ] as const)('says on the Run that $sandbox gives $network no open network', ({ sandbox, network, said }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const recorded: AgentEvent[] = []
      yield* committed(origin, 'main', { 'README.md': 'demo' })

      yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        sandbox,
        transcripts: (_work, entries) =>
          Effect.sync(
            () =>
              void recorded.push(
                ...entries.flatMap(({ event }) => (event.kind === 'open_network_ignored' ? [event] : []))
              )
          ),
        runAgent: () => Effect.succeed({ status: 'finished' as const })
      })(work(origin, { network }))

      expect(recorded).toEqual(said)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    "starts the Step again, its agent not started, when the forge stays down as it reads the base branch's file",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const origin = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

        yield* committed(origin, 'main', {
          'kitman.config.ts': repositoryConfig("{ network: ['registry.acme.test'] }")
        })

        // The Step's clone and its fetch go through; the base checkout's fetch and every retry of it get a 502.
        const httpForge = yield* flakyHttpForge(origin, advertisements => advertisements > 2)
        const { repoBinding } = work(origin)

        if (repoBinding === undefined) return yield* new TestFailure({ message: 'The Step has no repository' })

        const { outcome, started } = yield* hostsOfStep(
          rootDir,
          work(origin, { baseline: 'origin/main', repoBinding: { ...repoBinding, repositoryUrl: httpForge.url } })
        )

        expect(httpForge.failed()).toBeGreaterThan(1)
        expect(outcome).toMatchObject({
          status: 'failed',
          restart: { reason: 'forge_unreachable' },
          harnessStarted: false
        })
        expect(started).toEqual([])
      }).pipe(withoutRetryWaits, Effect.scoped, Effect.provide(services)),
    90_000
  )

  it.live("reads the base branch's file, not the one on the branch the Step works on", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      yield* committed(origin, 'kitman/run/run-1', {
        'kitman.config.ts': repositoryConfig("{ network: ['branch.acme.test'] }")
      })

      const { outcome, started } = yield* hostsOfStep(rootDir, work(origin, { baseline: 'origin/main' }))

      expect(outcome.status).toBe('completed')
      expect(started).toEqual([undefined])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live("gives a Step on another repository none of this repository's hosts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const declaring = yield* forge
      const other = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      yield* committed(declaring, 'main', {
        'kitman.config.ts': repositoryConfig("{ network: ['registry.acme.test'] }")
      })

      const declared = yield* hostsOfStep(rootDir, work(declaring))

      const repoBinding: AgentStepWorkUnit['repoBinding'] = {
        id: 'repo-2',
        provider: 'github',
        host: 'github.com',
        owner: 'kitman',
        name: 'other',
        repositoryUrl: other,
        defaultTargetBranch: 'main'
      }

      const elsewhere = yield* hostsOfStep(
        rootDir,
        work(other, { id: 'attempt-2', runId: 'run-2', branch: 'kitman/run/run-2', repoBinding })
      )

      expect(declared.started).toEqual([['registry.acme.test']])
      expect(elsewhere.started).toEqual([undefined])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('holds the Run to its constraints and tells the agent those its brief predates', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const asked: unknown[] = []
      const notes: (readonly string[] | undefined)[] = []

      yield* committed(origin, 'main', {
        'kitman.config.ts': repositoryConfig("{ constraints: ['No new dependencies', 'Keep the API'] }")
      })

      yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        holdConstraints: (_work, profile) =>
          Effect.sync(() => {
            asked.push(profile)

            return { added: ['No new dependencies'] }
          }),
        runAgent: (_work, _worktree, session) =>
          Effect.sync(() => {
            notes.push(session.notes)

            return { status: 'finished' as const }
          })
      })(work(origin, { baseline: 'origin/main' }))

      expect(asked).toEqual([
        {
          file: 'kitman.config.ts',
          constraints: ['No new dependencies', 'Keep the API'],
          platform: 'linux',
          subscriptionsBlocked: false,
          branch: 'main'
        }
      ])
      expect(notes).toEqual([
        [
          "The repository's kitman.config.ts at the Run's base branch holds the Run to these standing constraints too, as part of its Intent:\n- No new dependencies"
        ]
      ])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('tells Kitman a platform it did not know, and starts no agent for a project the Runner does not run', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const told: unknown[] = []
      const started: unknown[] = []

      const stepOn = (projectPlatforms: readonly ProjectPlatform[], id: string, known?: ProjectPlatform) =>
        agentStepExecutor({
          rootDir,
          projectPlatforms,
          heartbeat: () => Effect.succeed(submitted),
          holdConstraints: (_work, { platform, branch }) =>
            Effect.sync(() => {
              told.push({ id, platform, branch })

              return { added: [] }
            }),
          runAgent: step =>
            Effect.sync(() => {
              started.push({ id, projectPlatform: step.projectPlatform })

              return { status: 'finished' as const }
            })
        })(
          work(origin, {
            id,
            baseline: 'origin/main',
            ...(known === undefined ? undefined : { projectPlatform: known })
          })
        )

      yield* stepOn(['linux'], 'no-config')
      yield* stepOn(['linux'], 'known', 'linux')
      yield* committed(origin, 'main', { 'kitman.config.ts': repositoryConfig("{ sandbox: { platform: 'macos' } }") })

      expect(yield* stepOn(['linux'], 'on-linux')).toEqual({
        status: 'failed',
        failureSummary: expect.stringContaining('is a macOS project, which this Runner does not run')
      })

      yield* stepOn(['macos', 'linux'], 'on-a-mac')
      yield* committed(origin, 'main', { 'kitman.config.ts': repositoryConfig("{ sandbox: { platform: 'windows' } }") })

      expect(yield* stepOn(['macos', 'linux'], 'windows', 'macos')).toEqual({
        status: 'failed',
        failureSummary: expect.stringContaining('is a Windows project')
      })
      expect(told).toEqual([
        { id: 'no-config', platform: 'linux', branch: 'main' },
        { id: 'on-linux', platform: 'macos', branch: 'main' },
        { id: 'on-a-mac', platform: 'macos', branch: 'main' },
        { id: 'windows', platform: 'windows', branch: 'main' }
      ])
      expect(started).toEqual([
        { id: 'no-config', projectPlatform: 'linux' },
        { id: 'known', projectPlatform: 'linux' },
        { id: 'on-a-mac', projectPlatform: 'macos' }
      ])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('prepares the sandbox of the platform its base branch states now, not the one Kitman held', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const asked: unknown[] = []

      yield* agentStepExecutor({
        rootDir,
        platform: 'darwin',
        sandbox: step => {
          asked.push(step.projectPlatform)

          return 'host'
        },
        heartbeat: () => Effect.succeed(submitted),
        runAgent: () => Effect.succeed({ status: 'finished' as const })
      })(work(origin, { baseline: 'origin/main', projectPlatform: 'macos' }))

      expect(asked).toEqual(['linux'])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('runs a Step whose platform alone could not be told to Kitman', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      const outcome = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        holdConstraints: () => Effect.fail(new LeaseFault({ message: 'Kitman is away', code: 'unavailable' })),
        runAgent: () => Effect.succeed({ status: 'finished' as const })
      })(work(origin))

      expect(outcome.status).toBe('completed')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('fails the Step, starting no agent, when Kitman cannot hold the Run to its constraints', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      yield* committed(origin, 'main', { 'kitman.config.ts': repositoryConfig("{ constraints: ['Keep the API'] }") })

      const outcome = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        holdConstraints: () => Effect.fail(new LeaseFault({ message: 'Kitman is away', code: 'unavailable' })),
        runAgent: () => Effect.die('a Step its constraints did not hold started the agent')
      })(work(origin))

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: 'Kitman could not hold the Run to the standing constraints of kitman.config.ts: Kitman is away'
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('fails the Step with its evaluation error, starting no agent, when the file does not evaluate', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      yield* committed(origin, 'main', { 'kitman.config.ts': repositoryConfig("{ network: ['not a host'] }") })

      const { outcome, started } = yield* hostsOfStep(rootDir, work(origin, { baseline: 'origin/main' }))

      expect(started).toEqual([])
      expect(outcome).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/^kitman\.config\.ts does not evaluate to a Repository Profile: network/u)
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('disables git hooks on commit, push, and checkpoint so repository or agent hooks never execute', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const hooksDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-evil-hooks-' })
      const marker = `${hooksDir}/pwned`

      for (const hook of ['pre-commit', 'pre-push', 'reference-transaction']) {
        yield* fs.writeFileString(`${hooksDir}/${hook}`, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`)
        yield* fs.chmod(`${hooksDir}/${hook}`, 0o755)
      }

      const outcome = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          Effect.gen(function* () {
            yield* runCommand('git', ['-C', worktree, 'config', 'core.hooksPath', hooksDir])
            yield* fs.writeFileString(`${worktree}/SAFE.md`, 'safe\n')

            return { status: 'finished' as const }
          }).pipe(Effect.provide(services))
      })(work(origin))

      expect(outcome).toMatchObject({ status: 'completed' })
      expect(yield* fs.exists(marker)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    "pushes the agent's change, not failing the Step, when the repository's pre-commit hook would reject it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const origin = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        let agentCommitRejection: string | undefined

        const outcome = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, worktree) =>
            Effect.gen(function* () {
              yield* fs.makeDirectory(`${worktree}/.husky`)
              yield* fs.writeFileString(
                `${worktree}/.husky/pre-commit`,
                "#!/bin/sh\necho 'src/eta.ts:12:3 Expected blank line before this statement' >&2\nexit 1\n"
              )
              yield* fs.chmod(`${worktree}/.husky/pre-commit`, 0o755)
              yield* runCommand('git', ['-C', worktree, 'config', 'core.hooksPath', '.husky'])
              yield* fs.writeFileString(`${worktree}/WORK.md`, 'done\n')
              yield* runCommand('git', ['-C', worktree, 'add', '--all'])
              agentCommitRejection = yield* runCommand('git', [
                '-C',
                worktree,
                '-c',
                'user.name=Agent',
                '-c',
                'user.email=agent@example.test',
                'commit',
                '-m',
                'Work'
              ]).pipe(
                Effect.as(undefined),
                Effect.catchTag('CommandFailed', failed => Effect.succeed(failed.reason))
              )

              return { status: 'finished' as const }
            }).pipe(Effect.provide(services))
        })(work(origin))

        expect(agentCommitRejection).toMatch(
          /^exit code 1: .*src\/eta\.ts:12:3 Expected blank line before this statement/s
        )
        expect(outcome).toMatchObject({ status: 'completed' })
        expect(yield* runCommand('git', ['-C', origin, 'show', 'refs/heads/kitman/run/run-1:WORK.md'])).toBe('done\n')
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    'skips checkpoint push and session upload once outputSubmitted is true, and removes -profile worktree immediately',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const origin = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
        const updates = yield* Queue.unbounded<void>()
        let saves = 0

        yield* committed(origin, 'main', {
          'kitman.config.ts': repositoryConfig("{ network: ['registry.acme.test'] }")
        })

        const outcome = yield* agentStepExecutor({
          rootDir,
          home,
          checkpoints: {
            resume: () => Effect.undefined,
            save: () => Effect.sync(() => void (saves += 1)),
            sessionUpdated: () => Queue.take(updates)
          },
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, worktree) =>
            Effect.gen(function* () {
              // The -profile worktree was already removed right after reading kitman.config.ts.
              expect(yield* fs.exists(`${rootDir}/runs/run-1/attempt-1-profile`)).toBe(false)
              yield* fs.writeFileString(`${worktree}/WORK.md`, 'done\n')
              yield* Queue.offer(updates, undefined)
              yield* Effect.sleep('100 millis')

              return { status: 'finished' as const }
            }).pipe(Effect.provide(services))
        })(work(origin, { baseline: 'origin/main' }))

        expect(outcome).toMatchObject({ status: 'completed' })
        expect(saves).toBe(0)

        // Dropping the Run also prunes Claude's project dir for its worktree.
        const worktree = `${rootDir}/runs/run-1/attempt-1`
        const claudeDir = `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
        yield* fs.makeDirectory(claudeDir, { recursive: true })
        yield* fs.writeFileString(`${claudeDir}/session.jsonl`, '{}\n')
        yield* runCheckouts(rootDir, undefined, { home }).drop('run-1')
        expect(yield* fs.exists(claudeDir)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('forwards expectsPostgres from the base branch sandbox.services to runAgent', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const seen: (boolean | undefined)[] = []

      const runWithConfig = (config: string) =>
        Effect.gen(function* () {
          yield* committed(origin, 'main', { 'kitman.config.ts': repositoryConfig(config) })
          yield* agentStepExecutor({
            rootDir,
            heartbeat: () => Effect.succeed(submitted),
            runAgent: hosted =>
              Effect.sync(() => {
                seen.push(hosted.expectsPostgres)

                return { status: 'finished' as const }
              })
          })(work(origin, { baseline: 'origin/main' }))
        })

      yield* runWithConfig(
        "{ checks: { test: 'true' }, sandbox: { services: [{ kind: 'postgres', checks: ['test'] }] } }"
      )
      yield* runWithConfig("{ checks: { test: 'true' } }")

      expect(seen).toEqual([true, undefined])
    }).pipe(Effect.scoped, Effect.provide(services))
  )
})

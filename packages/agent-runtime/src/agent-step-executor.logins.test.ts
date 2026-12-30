import { describe, expect, it } from '@effect/vitest'
import type { TranscriptAppendEntry } from '@kitman/core'
import { Compression } from '@kitman/core/compression'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type { AgentStepRun, PlacedSession } from './agent-step-executor'
import { agentStepExecutor, forge, kitman, services, submitted, work } from './agent-step-executor.test-support'
import { runCommand } from './command'
import { RunnerLoginInvalid } from './runner-logins'

const login = 'sk-ant-oat01-a-login-of-the-owner-0123456789'

const loginInBase64 = 'c2stYW50LW9hdDAxLWEtbG9naW4tb2YtdGhlLW93bmVyLTAxMjM0NTY3ODk='

const attempt = Effect.fnUntraced(function* (
  origin: string,
  runAgent: AgentStepRun,
  {
    isSubmitted = false,
    logins = Effect.succeed([login])
  }: {
    readonly isSubmitted?: boolean
    readonly logins?: Effect.Effect<readonly string[], RunnerLoginInvalid>
  } = {}
) {
  const fs = yield* FileSystem.FileSystem
  const { checkpoints, saved } = yield* kitman
  const entries: TranscriptAppendEntry[] = []

  const outcome = yield* agentStepExecutor({
    rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' }),
    home: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' }),
    sandbox: 'docker',
    checkpoints,
    checkpointEvery: '1 hour',
    transcripts: (_work, sent) => Effect.sync(() => void entries.push(...sent)),
    heartbeat: () => Effect.succeed(isSubmitted ? submitted : { settled: false }),
    logins,
    runAgent
  })(work(origin, { brief: { ...work(origin).brief, harness: 'claude' } }))

  return { outcome, saved, events: entries.map(({ event }) => event) }
})

const writeSession = (session: PlacedSession, said: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const project = `${session.configDir}/home/.claude/projects/-workspace`
    yield* fs.makeDirectory(project, { recursive: true })

    yield* fs.writeFileString(
      `${project}/${session.id}.jsonl`,
      `${encodeJsonStringSync({ type: 'assistant', message: { content: [{ type: 'text', text: said }] } })}\n`
    )
  })

const stopped = { status: 'failed', summary: 'It stopped' } as const

const git = (origin: string, ...args: readonly string[]) => runCommand('git', ['-C', origin, ...args])

const told = (events: readonly { readonly kind: string }[]) =>
  events.filter(({ kind }) => kind === 'login_removed').length

describe.concurrent('a login of the Runner', () => {
  it.live(
    'is in neither the checkpoint of a session it was written into nor the Transcript, and its owner is told',
    () =>
      Effect.gen(function* () {
        const origin = yield* forge

        const { saved, events } = yield* attempt(origin, (_work, _worktree, session) =>
          Effect.as(writeSession(session, `I read ${login} and ${loginInBase64}.`), stopped).pipe(
            Effect.provide(services),
            Effect.orDie
          )
        )

        const kept = yield* (yield* Compression).zstd.decompress(saved.at(-1)?.session?.content ?? new Uint8Array())
        const said = 'I read [login removed] and [login removed].'

        expect(new TextDecoder().decode(kept)).toContain(said)
        expect(events).toContainEqual({ kind: 'message', role: 'assistant', text: said })
        expect(encodeJsonStringSync(events)).not.toContain(login)
        expect(told(events)).toBe(1)
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('leaves a file that holds it out of the checkpoint, or as the commit before has it', () =>
    Effect.gen(function* () {
      const origin = yield* forge

      const { saved, events } = yield* attempt(origin, (_work, worktree) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          yield* fs.writeFileString(`${worktree}/README.md`, `hello ${login}\n`)
          yield* fs.writeFileString(`${worktree}/encoded.txt`, loginInBase64)
          yield* fs.writeFileString(`${worktree}/${login}.txt`, 'named after it')
          yield* fs.writeFileString(`${worktree}/kept.txt`, 'work\n')

          return stopped
        }).pipe(Effect.provide(services), Effect.orDie)
      )

      const revision = saved.at(-1)?.revision ?? ''

      expect(yield* git(origin, 'ls-tree', '-r', '--name-only', revision)).toBe('README.md\nkept.txt\n')
      expect(yield* git(origin, 'show', `${revision}:README.md`)).toBe('hello\n')
      expect(told(events)).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    'that the agent committed leaves the checkpoint the rest of its work, on the commit the Step started from',
    () =>
      Effect.gen(function* () {
        const origin = yield* forge

        const { saved, events } = yield* attempt(origin, (_work, worktree, session) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            yield* writeSession(session, 'I committed my notes.')
            yield* fs.writeFileString(`${worktree}/notes.txt`, login)
            yield* fs.writeFileString(`${worktree}/kept.txt`, 'work\n')
            yield* git(worktree, 'add', '--all')
            yield* git(worktree, '-c', 'user.name=A', '-c', 'user.email=a@example.test', 'commit', '-qm', 'notes')
            yield* fs.writeFileString(`${worktree}/later.txt`, 'more\n')

            return stopped
          }).pipe(Effect.provide(services), Effect.orDie)
        )

        const checkpoint = saved.at(-1)
        const revision = checkpoint?.revision ?? ''

        expect(checkpoint?.session).toBeDefined()
        expect(yield* git(origin, 'ls-tree', '-r', '--name-only', revision)).toBe('README.md\nkept.txt\nlater.txt\n')
        expect(yield* git(origin, 'rev-parse', `${revision}^`)).toBe(yield* git(origin, 'rev-parse', 'main'))
        expect(told(events)).toBe(1)
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('has the push of a tracked file that holds it refused, and the file named without the login', () =>
    Effect.gen(function* () {
      const origin = yield* forge

      const { outcome, events } = yield* attempt(
        origin,
        (_work, worktree) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            yield* fs.writeFileString(`${worktree}/README.md`, `hello ${login}\n`)

            return { status: 'finished' as const }
          }).pipe(Effect.provide(services), Effect.orDie),
        { isSubmitted: true }
      )

      expect(outcome).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/README\.md.*[Rr]evoke/su)
      })
      expect(encodeJsonStringSync(outcome)).not.toContain(login)
      expect(yield* git(origin, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main\n')
      expect(told(events)).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('has a push refused for a commit that a later one takes it out of, also where only its message has it', () =>
    Effect.gen(function* () {
      const origin = yield* forge

      const { outcome } = yield* attempt(
        origin,
        (_work, worktree) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem

            const commit = (message: string) =>
              Effect.andThen(
                git(worktree, 'add', '--all'),
                git(worktree, '-c', 'user.name=A', '-c', 'user.email=a@example.test', 'commit', '-qm', message)
              )

            yield* fs.writeFileString(`${worktree}/notes.txt`, login)
            yield* commit('notes')
            yield* fs.remove(`${worktree}/notes.txt`)
            yield* commit(`without ${login}`)

            return { status: 'finished' as const }
          }).pipe(Effect.provide(services), Effect.orDie),
        { isSubmitted: true }
      )

      expect(outcome).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/the message of commit [0-9a-f]{12}.*notes\.txt/su)
      })
      expect(yield* git(origin, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main\n')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('is said to have been found in no Run whose Steps do not hold it, and their work is pushed', () =>
    Effect.gen(function* () {
      const origin = yield* forge

      const { outcome, events } = yield* attempt(
        origin,
        (_work, worktree, session) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            yield* writeSession(session, 'Done.')
            yield* fs.writeFileString(`${worktree}/kept.txt`, 'work\n')

            return { status: 'finished' as const }
          }).pipe(Effect.provide(services), Effect.orDie),
        { isSubmitted: true }
      )

      expect(outcome).toMatchObject({ status: 'completed' })
      expect(yield* git(origin, 'show', 'kitman/run/run-1:kept.txt')).toBe('work\n')
      expect(told(events)).toBe(0)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('that cannot be read fails the Step before its agent starts', () =>
    Effect.gen(function* () {
      const message = 'This Runner cannot read its claude login'

      const { outcome } = yield* attempt(yield* forge, () => Effect.die('the agent started'), {
        logins: Effect.fail(new RunnerLoginInvalid({ message }))
      })

      expect(outcome).toEqual({ status: 'failed', failureSummary: message })
    }).pipe(Effect.scoped, Effect.provide(services))
  )
})

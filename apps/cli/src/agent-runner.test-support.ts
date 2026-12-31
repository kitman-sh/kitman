import type * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { makeCheckEnvironments } from '@kitman/agent-runtime/check-environments'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { runCommand } from '@kitman/agent-runtime/command'
import { signedFor, testAuthority } from '@kitman/agent-runtime/egress/signed-for.test-support'
import { Engine } from '@kitman/agent-runtime/environment/engine'
import { engineFiles } from '@kitman/agent-runtime/environment/engine-files'
import { listening, portOf } from '@kitman/agent-runtime/half-close.test-support'
import { runnerAuthorityDirectory } from '@kitman/agent-runtime/runner-authority'
import { decodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import { mintStepCredential } from '@kitman/core/step-brief'
import type { RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as Config from 'effect/Config'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as Schedule from 'effect/Schedule'
import * as Scope from 'effect/Scope'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the Runner's process asks Kitman over HTTP
import { createServer } from 'node:http'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the agent's Kitman is a real TLS server
import { createServer as createSecureServer } from 'node:https'
import { agentWork, fakeStepKitman, runsInShell, submitsOutput } from './agent-steps.test-support'
import { herdrRunnerRootDir } from './commands'
import { egressAuthorities } from './egress-for-tests'
import { downloads } from './engine-downloads.test-support'
import { egressService } from './engine-service.test-support'
import { EgressUnderTest, EngineFilesUnderTest, kitmanImage } from './environments.test-support'
import { type ClaudeCall, fakeClaudeModel } from './fake-claude-model.test-support'
import { compiledKitman } from './harnesses.test-support'
import { loopbackAddress, modelHost, onHttpsPort } from './model-host.test-support'
import { cliTest } from './test-support'

/** What a Runner in a process of its own asks the test that started it. */
export type AskedCall = 'claim' | 'heartbeat' | 'release' | 'complete' | 'workUnitHolds' | 'appendTranscript'

export type CallInput<Name extends AskedCall> = Parameters<RunnerRpcClient[Name]>[0]

export type CallAnswer<Name extends AskedCall> = Effect.Success<ReturnType<RunnerRpcClient[Name]>>

type AnsweredCalls = { readonly [Name in AskedCall]: (input: CallInput<Name>) => CallAnswer<Name> }

type Entry = CallInput<'appendTranscript'>['entries'][number]

export type AgentRunnerSettings = {
  readonly runnerId: string
  readonly apiUrl: string
  readonly rpcUrl: string
  readonly session: string
  readonly engineSocket: string
  readonly egressSocket: string
  readonly downloads: string
  readonly env: Readonly<Record<string, string>>
}

const runnerId = 'runner-1'

const key = 'sk-ant-api03-planted-key-of-the-runner'

/**
 * Kitman as the Runner of one Step reaches it. It gives the Step out anew, under a new lease and with `steers`, to a
 * Runner that names it as its own, and stores each Transcript entry once, by its number.
 */
const kitmanOfStep = (work: ReturnType<typeof agentWork>, steers: readonly string[]) =>
  Effect.gen(function* () {
    const completed = yield* Deferred.make<CallInput<'complete'>>()
    const entries = new Map<number, Entry['event']>()
    const changed: Entry[] = []
    let leases = 0
    let isHeld = false

    const credential = () =>
      mintStepCredential('secret-of-the-test', {
        stepAttemptId: work.id,
        leaseId: `lease-${leases}`,
        fencingToken: String(leases)
      })

    const agents = fakeStepKitman(credential)

    const calls: AnsweredCalls = {
      claim: ({ capacitySlot, carriesOn }) => {
        const isOwn = leases === 0 || carriesOn?.includes(work.id) === true

        if (isHeld || !isOwn || !capacitySlot.startsWith('io')) return {}
        leases += 1
        isHeld = true

        return {
          workUnit: {
            ...work,
            stepCredential: credential(),
            lease: { ...work.lease, capacitySlot, leaseId: `lease-${leases}`, fencingToken: String(leases) },
            ...(leases === 1 ? undefined : { transcriptSequence: Math.max(0, ...entries.keys()), steers })
          }
        }
      },
      heartbeat: () => ({ settled: false, outputSubmitted: agents.outputs.length > 0 }),
      release: () => {
        isHeld = false
      },
      complete: completion => {
        isHeld = false
        Deferred.doneUnsafe(completed, Effect.succeed(completion))
      },
      workUnitHolds: workUnitIds =>
        workUnitIds.map(workUnitId =>
          isHeld
            ? { workUnitId, state: 'held' as const }
            : { workUnitId, state: 'unclaimed' as const, unclaimedMillis: 1000 }
        ),
      appendTranscript: given => {
        for (const entry of given.entries) {
          const held = entries.get(entry.sequence)

          if (held === undefined) entries.set(entry.sequence, entry.event)
          else if (!Bun.deepEquals(held, entry.event)) changed.push(entry)
        }
      }
    }

    return {
      calls,
      agents,
      completed: Deferred.await(completed),
      /** Its lease ends, as when nothing is heard from its Runner any more. */
      losesRunner: Effect.sync(() => void (isHeld = false)),
      transcript: () => ({
        entries: [...entries]
          .toSorted(([one], [other]) => one - other)
          .map(([sequence, event]) => ({ sequence, event })),
        /** Those sent again with something else under their number. */
        changed
      }),
      claims: () => leases
    }
  })

/** What the test does to the Runner and the Egress while an agent works, and the Environment that is in. */
export type AtWork = {
  readonly environment: string
  readonly runner: {
    readonly end: (signal: 'SIGKILL' | 'SIGTERM') => Effect.Effect<void>
    readonly start: Effect.Effect<void>
    /** Waits until the Runner has claimed the Step again and had time to attach to its agent. */
    readonly isBack: Effect.Effect<void>
  }
  readonly egress: { readonly stop: Effect.Effect<void>; readonly start: Effect.Effect<void> }
}

/**
 * Has `kitman runner start`, in a process of its own and set to `vm`, work on one Claude Code Step to its end, with an
 * Egress that is a service of its own. The model has the agent make `calls`, and `before` runs ahead of each.
 */
export const agentRunnerOn = Effect.fnUntraced(function* (
  calls: readonly ClaudeCall[],
  before: (call: number, atWork: AtWork) => Effect.Effect<void>,
  { steers = [] }: { readonly steers?: readonly string[] } = {}
) {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const scope = yield* Effect.scope
  const engine = yield* Engine
  const files = yield* EngineFilesUnderTest
  yield* kitmanImage
  yield* compiledKitman(files)
  const origin = yield* checkedOrigin({ main: {}, feature: {} })
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kagr-' })
  const session = `kitman-test-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`

  yield* Effect.addFinalizer(() =>
    Effect.ignore(runCommand('herdr-core', ['server', 'stop'], { env: { HC_SESSION: session, HC_SOCKET: '' } }))
  )

  const authority = testAuthority('Authority of the hosts')
  const upstreamCA = `${directory}/hosts.pem`
  yield* fs.writeFileString(upstreamCA, authority.certPem)
  const modelAddress = yield* loopbackAddress

  const egress = yield* egressService(`${(yield* EgressUnderTest).runnerId}-agents`, {
    program: [
      process.execPath,
      `${import.meta.dirname}/egress-for-tests.ts`,
      '--upstream-ca',
      upstreamCA,
      '--at',
      `${modelHost}=${modelAddress}`
    ]
  })

  const home = `${directory}/home`
  const env = { HOME: home, XDG_CONFIG_HOME: home, ANTHROPIC_API_KEY: key, PATH: yield* Config.String('PATH') }
  yield* fs.makeDirectory(home)
  const dataDir = yield* cliTest(() => herdrRunnerRootDir, env)
  const own = engineFiles(dataDir, runnerId)
  yield* fs.makeDirectory(own.directory, { recursive: true })

  // The Runner finds the Engine and the Egress under test where its own would be.
  for (const part of ['versions', 'state', 'images', 'snapshots', 'harnesses', 'programs', 'socket'] as const)
    yield* fs.symlink(files[part], own[part])

  const authorities = runnerAuthorityDirectory(dataDir, runnerId)
  yield* fs.makeDirectory(authorities.slice(0, authorities.lastIndexOf('/')), { recursive: true })
  yield* fs.makeDirectory(egressAuthorities(egress.files.directory), { recursive: true })
  yield* fs.symlink(egressAuthorities(egress.files.directory), authorities)

  const work = agentWork(origin, { runId: `run-${SecureRandom.uuidV4Unsafe().slice(0, 8)}` })
  const kitman = yield* kitmanOfStep(work, steers)

  const kitmanPort = yield* Effect.flatMap(
    listening(createSecureServer(signedFor(authority, 'kitman.test'), kitman.agents.answer)),
    portOf
  )

  const answerTo = <Name extends AskedCall>(name: Name, body: string) =>
    // SAFETY: the Runner's process gives each call its own input.
    encodeUnknownJsonStringSync({ answer: kitman.calls[name](decodeJsonStringSync(body) as CallInput<Name>) })

  const rpcPort = yield* Effect.flatMap(
    listening(
      createServer((request, response) => {
        let body = ''
        request.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')))
        // SAFETY: the Runner's process asks only these.
        request.on('end', () => response.end(answerTo(request.url?.slice(1) as AskedCall, body)))
      })
    ),
    portOf
  )

  const settings: AgentRunnerSettings = {
    runnerId,
    apiUrl: `https://kitman.test:${kitmanPort}`,
    rpcUrl: `http://127.0.0.1:${rpcPort}`,
    session,
    engineSocket: files.socket,
    egressSocket: egress.files.socket,
    downloads: `${yield* downloads}/harnesses`,
    env
  }

  const settingsFile = `${directory}/settings.json`
  yield* fs.writeFileString(settingsFile, encodeUnknownJsonStringSync(settings))

  let running: ChildProcessSpawner.ChildProcessHandle | undefined

  const start = spawner
    .spawn(
      ChildProcess.make(process.execPath, [`${import.meta.dirname}/agent-runner-process.fixture.ts`, settingsFile], {
        stdin: 'ignore',
        stdout: 'inherit',
        stderr: 'inherit'
      })
    )
    .pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.map(handle => void (running = handle)),
      Effect.orDie
    )

  const end = (killSignal: 'SIGKILL' | 'SIGTERM') =>
    Effect.suspend(() => running?.kill({ killSignal }) ?? Effect.void).pipe(
      Effect.orDie,
      Effect.andThen(kitman.losesRunner)
    )

  const isBack = Effect.sync(kitman.claims).pipe(
    Effect.repeat({ until: claims => claims > 1, schedule: Schedule.spaced('200 millis') }),
    Effect.andThen(Effect.sleep('15 seconds'))
  )

  const services = yield* Effect.context<BunServices.BunServices>()
  const environments = engine.list({ runnerId, kind: 'agent', workUnitId: work.id }).pipe(Effect.orDie)
  const checkEnvironments = makeCheckEnvironments({ engine, runnerId, noteKey: 'test' })

  const settleRun = checkEnvironments
    .sweep(
      () => Effect.succeed([]),
      () => Effect.succeed([work.runId])
    )
    .pipe(Effect.ignore)

  yield* Effect.addFinalizer(() => settleRun)

  const model = yield* fakeClaudeModel(calls, {
    key,
    tls: signedFor(authority, modelHost),
    before: call =>
      Effect.flatMap(environments, ([environment]) =>
        before(call, {
          environment: environment?.id ?? '',
          runner: { end, start, isBack },
          egress: {
            stop: egress.stop.pipe(Effect.orDie, Effect.provide(services)),
            start: egress.start.pipe(Effect.orDie, Effect.provide(services))
          }
        })
      )
  })

  yield* onHttpsPort(modelAddress, model.port)
  yield* start

  const completion = yield* kitman.completed.pipe(Effect.timeout('8 minutes'))

  return {
    completion,
    origin,
    outputs: kitman.agents.outputs,
    toolOutputs: model.outputs(),
    conversation: model.conversation(),
    claims: kitman.claims(),
    transcript: kitman.transcript(),
    left: environments,
    runId: work.runId,
    workUnitId: work.id,
    settleRun
  }
})

/** Three commands that each add a line to the work, and the Output. */
export const threeLines = [
  ...['first', 'second', 'third'].map(line => runsInShell(`sleep 2; echo ${line} | tee -a lines.txt`)),
  submitsOutput
]

type Ran = Effect.Success<ReturnType<typeof agentRunnerOn>>

/** Holds a Step that made the calls of `threeLines` to one end, with each entry of its Transcript once. */
export const expectFinishedOnce = ({
  completion,
  origin,
  outputs,
  toolOutputs,
  transcript,
  left,
  runId,
  workUnitId,
  settleRun
}: Ran) =>
  Effect.gen(function* () {
    const events = transcript.entries.map(({ event }) => event)
    const results = events.flatMap(event => (event.kind === 'tool_result' ? [encodeUnknownJsonStringSync(event)] : []))

    expect(completion.outcome).toEqual(expect.objectContaining({ status: 'completed' }))
    expect(outputs).toEqual(['{"output":{"done":true}}'])
    expect(toolOutputs).toHaveLength(threeLines.length)
    expect(yield* origin.git('show', 'worked:lines.txt')).toBe('first\nsecond\nthird')
    // The completed Step's Environment stays idle for the Run until the Run settles.
    expect(yield* left).toMatchObject([{ state: 'running', work: { kind: 'agent', runId, workUnitId, idle: true } }])
    yield* settleRun
    expect(yield* left).toEqual([])

    expect(transcript.changed).toEqual([])
    expect(transcript.entries.map(({ sequence }) => sequence)).toEqual(transcript.entries.map((_, index) => index + 1))
    expect(events.filter(({ kind }) => kind === 'tool_call')).toHaveLength(threeLines.length)
    expect(results).toHaveLength(threeLines.length)

    for (const line of ['first', 'second', 'third'])
      expect(results.filter(result => result.includes(line))).toHaveLength(1)
  })

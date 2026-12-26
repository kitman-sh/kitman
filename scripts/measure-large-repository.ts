// Measures how one repository behaves in an Environment, beside a worktree on this machine as Runners use today. It
// starts an Engine of its own, and leaves only the Engine's download and what Docker caches of the image's build.
// docs/research/environments/large-repositories.md has the results for two very large repositories, which take hours and
// tens of GB.
import { runCommand } from '@kitman/agent-runtime/command'
import { closedNetwork } from '@kitman/agent-runtime/environment/engine-http'
import { engineAnswers } from '@kitman/agent-runtime/environment/engine-health'
import { engineProgram, type EngineFiles } from '@kitman/agent-runtime/environment/engine-files'
import { installEngineVersion } from '@kitman/agent-runtime/environment/engine-install'
import { pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'
import { requestEngine } from '@kitman/agent-runtime/environment/engine-request'
import { environmentImageArchive } from '@kitman/agent-runtime/environment/environment-image'
import { environmentObstacle } from '@kitman/agent-runtime/environment/environment-obstacle.test-support'
import { freePort } from '@kitman/agent-runtime/half-close.test-support'
import { probeCowSupport } from '@kitman/agent-runtime/warm-bases'
import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { cpus, loadavg, release, totalmem } from 'node:os'
import { checkOutInside, copyIn, type EngineMachine, inMachine } from '../apps/cli/src/checkout.test-support'
import { egressDeciderTo } from '../apps/cli/src/egress-decider.test-support'
import { downloads, engineFilesWithKeptDownload } from '../apps/cli/src/engine-downloads.test-support'
import { runScript, ScriptError } from './script'

const usage = `usage: bun scripts/measure-large-repository.ts <https URL or directory of a repository> [options]
  --rounds <n>     how often each step is measured (3)
  --sizes <list>   GiB of files in the snapshots of the size series, or none (0,0.5,1,2,4,8,12)
  --disk-gib <n>   disk of the repository's Environments (20); one of many small files needs a larger one
It needs KVM, Docker, bash, curl and git, and disk for several copies of the repository.`

type Flags = {
  readonly repository: string
  readonly rounds: number
  readonly sizes: readonly number[]
  readonly diskGib: number
}

const defaultFlags = { rounds: '3', sizes: '0,0.5,1,2,4,8,12', 'disk-gib': '20' }

/** What the arguments ask for, or undefined when they make no sense. */
const flagsOf = ([repository = '', ...rest]: readonly string[]): Flags | undefined => {
  const given = new Map<string, string>(Object.entries(defaultFlags))

  for (let at = 0; at < rest.length; at += 2) {
    const name = rest[at]?.replace(/^--/u, '') ?? ''
    const value = rest[at + 1]

    if (!given.has(name) || value === undefined) return undefined
    given.set(name, value)
  }

  const rounds = Number(given.get('rounds'))
  const diskGib = Number(given.get('disk-gib'))
  const sizes = given.get('sizes') === 'none' ? [] : (given.get('sizes') ?? '').split(',').map(Number)
  const whole = (value: number) => Number.isSafeInteger(value) && value > 0

  // Any other URL could need a login: ssh a key, and one with a user a password.
  if (repository === '' || /^-|^(?!https:)[\w+.@-]+:|^https:\/\/[^/]*@/u.test(repository)) return undefined

  return whole(rounds) && whole(diskGib) && sizes.every(size => Number.isFinite(size) && size >= 0)
    ? { repository, rounds, sizes, diskGib }
    : undefined
}

type Numbers = Readonly<Record<string, number>>

/** The size of a VM the Runner would give a Step. */
const vmSize = { cpus: 4, memoryMb: 4096 }

/** The least disk of a VM of the size series, and what it has beyond the files. */
const sizeSeriesDisk = { leastGib: 24, spareGib: 12 }

const checkout = '/workspace/project'

/** Where a VM finds this machine's Git server. */
const gitServer = '192.0.2.1:9418'

const seconds = (millis: number) => Number((millis / 1000).toFixed(2))

const betweenSteps = 'preparing or cleaning up'

let activity = { name: betweenSteps, from: 0 }

const nowRuns = (name: string) =>
  Effect.map(Clock.currentTimeMillis, from => {
    activity = { name, from }
  })

/** Names `effect` in the lines of `saysItRuns` while it runs. */
const during = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    nowRuns(name),
    () => effect,
    () => nowRuns(betweenSteps)
  )

/** Says every half minute what still runs, its cleanup too, so that nothing long looks stuck. */
const saysItRuns = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(
    effect,
    Effect.gen(function* () {
      yield* nowRuns(betweenSteps)

      while (true) {
        yield* Effect.sleep('30 seconds')
        const { name, from } = activity
        yield* Console.log(
          `  ${name}: still running after ${Math.round(seconds((yield* Clock.currentTimeMillis) - from))} s`
        )
      }
    })
  )

/** Times steps, prints each as it ends, and keeps them for one table. */
const makeRecord = () => {
  const rows = new Map<string, string[]>()

  return {
    /** Runs a step and records its time, with the numbers `beside` gives of its result. */
    time: Effect.fnUntraced(function* <A, E, R, E2 = never, R2 = never>(
      where: string,
      step: string,
      effect: Effect.Effect<A, E, R>,
      beside?: (result: A) => Effect.Effect<Numbers, E2, R2>
    ) {
      const from = yield* Clock.currentTimeMillis
      const result = yield* during(`${where}, ${step}`, effect)
      const took = seconds((yield* Clock.currentTimeMillis) - from)
      const load = Number((loadavg()[0] ?? 0).toFixed(1))
      const numbers = { ...(beside === undefined ? undefined : yield* beside(result)), load }

      const cell = `${took} s (${Object.entries(numbers)
        .map(([name, value]) => `${name} ${value}`)
        .join(', ')})`

      const row = `| ${where} | ${step} |`
      rows.set(row, [...(rows.get(row) ?? []), cell])
      yield* Console.log(`${where}, ${step}: ${cell}`)

      return result
    }),
    table: () =>
      [
        '| Where | Step | Each round |',
        '| --- | --- | --- |',
        ...Array.from(rows, ([row, cells]) => `${row} ${cells.join('; ')} |`)
      ].join('\n')
  }
}

type Recorder = ReturnType<typeof makeRecord>

/** Runs commands with a home directory of their own, so that none finds a login or a setting of this user. */
const makeRun = (home: string, path: string) => {
  const env = {
    PATH: path,
    HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: ''
  }

  const run = (argv: readonly string[], cwd = home) =>
    Effect.gen(function* () {
      const from = yield* Clock.currentTimeMillis

      const { child, said, error } = yield* Effect.acquireUseRelease(
        Effect.sync(() => Bun.spawn([...argv], { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })),
        child =>
          Effect.map(
            Effect.promise(() =>
              Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
            ),
            ([said, error]) => ({ child, said, error })
          ),
        child => Effect.sync(() => child.kill())
      )

      if (child.exitCode !== 0)
        return yield* new ScriptError({
          message: `${argv.join(' ').slice(0, 500)} exited with ${child.exitCode}: ${error.trim().slice(-500)}`
        })

      return {
        said: said.trim(),
        seconds: seconds((yield* Clock.currentTimeMillis) - from),
        /** The memory of the largest process it started on this machine. */
        peakMb: Math.round((child.resourceUsage()?.maxRSS ?? 0) / 1024 ** 2)
      }
    })

  return {
    env,
    run,
    git: (directory: string, ...args: readonly string[]) => run(['git', '-C', directory, ...args]),
    /** Runs a script with `args` as $1 and on. */
    bash: (script: string, ...args: readonly string[]) =>
      run(['bash', '-e', '-o', 'pipefail', '-c', script, 'bash', ...args])
  }
}

type Runner = ReturnType<typeof makeRun>

type Ran = Effect.Success<ReturnType<Runner['run']>>

const peak = ({ peakMb }: Ran) => Effect.succeed({ peakMb })

/** Changes up to 20 tracked files of the checkout it runs in, and adds two. */
export const changeFiles = `git -c core.quotePath=false ls-files -s |
  awk -F '\\t' '/^100644/ && $2 !~ /^"/ && ++files % 4001 == 7 && changed++ < 20 { print $2 }' |
  while IFS= read -r file; do echo changed >>"$file"; done
echo a >"$(mktemp ./kitman-new-XXXXXX)"
echo b >"$(mktemp ./kitman-new-XXXXXX)"`

/** Saves the changed files of the checkout it runs in as a Git bundle, leaving the checkout's index as it is. */
const bundleChanges = (bundle: string) => `index=$(git rev-parse --path-format=absolute --git-path index)
cp "$index" "$index.kitman"
export GIT_INDEX_FILE="$index.kitman"
git add --all
tree=$(git write-tree)
commit=$(git -c user.name=Kitman -c user.email=kitman@example.invalid commit-tree "$tree" -p HEAD -m changed)
git update-ref refs/kitman/changed "$commit"
git bundle create --quiet "${bundle}" HEAD..refs/kitman/changed
git update-ref -d refs/kitman/changed
rm "$index.kitman"
stat -c %s "${bundle}"`

/** The same steps as a Runner takes them today, on this machine. */
const measureToday = Effect.fnUntraced(function* (
  { bash, git, run }: Runner,
  { time }: Recorder,
  { work, repository, rounds }: { readonly work: string; readonly repository: string; readonly rounds: number }
) {
  const fs = yield* FileSystem.FileSystem
  const cow = yield* probeCowSupport(work, `${work}/home`)

  if (!cow) yield* Console.log('This disk copies no files by reference, so there are no warm bases to measure.')

  for (let round = 1; round <= rounds; round += 1)
    yield* Effect.scoped(
      Effect.gen(function* () {
        const directory = yield* fs.makeTempDirectoryScoped({ directory: work, prefix: 'today-' })
        const inDirectory = (name: string) => `${directory}/${name}`
        const worktree = inDirectory('worktree')
        const base = inDirectory('base')
        const seeded = inDirectory('seeded')

        const status = (of: string) => git(of, 'status', '--porcelain')
        const copy = (from: string, to: string) => run(['cp', '--reflink=always', '-a', from, to])

        yield* time('today', 'add a worktree', git(repository, 'worktree', 'add', '--detach', worktree, 'HEAD'), ran =>
          Effect.map(run(['du', '-sm', worktree]), ({ said }) => ({
            peakMb: ran.peakMb,
            diskMb: Number.parseInt(said)
          }))
        )
        yield* time('today', 'first git status', status(worktree), peak)
        yield* time('today', 'second git status', status(worktree), peak)

        if (cow) {
          yield* time('today', 'save a warm base', copy(worktree, base), peak)
          yield* time(
            'today',
            'start from a warm base',
            Effect.andThen(
              copy(base, seeded),
              bash(
                `rm -rf "$1/.git"
git -C "$3" worktree add --no-checkout --detach "$2" HEAD
mv "$2/.git" "$1/.git"
rm -rf "$2"
git -C "$3" worktree repair "$1"
git -C "$1" read-tree HEAD`,
                seeded,
                inDirectory('meta'),
                repository
              )
            ),
            peak
          )
          yield* time('today', 'first git status from a warm base', status(seeded), peak)
        }

        yield* bash(`cd "$1"; ${changeFiles}`, worktree)
        yield* time(
          'today',
          'read the change out as a bundle',
          bash(`cd "$1"; ${bundleChanges(inDirectory('changed.bundle'))}`, worktree),
          ({ peakMb, said }) => Effect.succeed({ peakMb, bytes: Number(said) })
        )
        yield* time(
          'today',
          'bare clone for a check',
          run(['git', 'clone', '--quiet', '--bare', '--no-hardlinks', repository, inDirectory('bare')]),
          peak
        )
      })
    ).pipe(Effect.ensuring(Effect.ignore(git(repository, 'worktree', 'prune'))))
})

const Executed = Schema.fromJsonString(Schema.Struct({ exitCode: Schema.Int, stderr: Schema.String }))

const Inspected = Schema.fromJsonString(Schema.Struct({ pid: Schema.Int }))

/** An Engine of this script's own, with the machines it is asked for. It is gone with the scope. */
const ownEngine = Effect.fnUntraced(function* (
  { env, run }: Runner,
  work: string,
  image: string,
  options: readonly string[] = []
) {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const directory = yield* fs.makeTempDirectoryScoped({ directory: work, prefix: 'engine-' })

  const files: EngineFiles = {
    ...(yield* engineFilesWithKeptDownload(directory)),
    images: image.slice(0, image.lastIndexOf('/')),
    // The path of a Unix socket has to be short.
    socket: `${yield* fs.makeTempDirectoryScoped({ prefix: 'kenv-' })}/engine.sock`
  }

  yield* spawner.spawn(
    ChildProcess.make(
      engineProgram(files, pinnedEngine.version),
      [
        'serve',
        '--state-dir',
        files.state,
        'start',
        '--listen',
        `unix://${files.socket}`,
        '--guest-rollout-port',
        String(yield* freePort),
        '--local-image-dir',
        files.images,
        ...options
      ],
      { env, extendEnv: false, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', forceKillAfter: '20 seconds' }
    )
  )

  if (!(yield* engineAnswers(files.socket, pinnedEngine.version, '30 seconds')))
    return yield* new ScriptError({ message: `smolvm ${pinnedEngine.version} does not answer` })

  const send = (method: 'GET' | 'POST' | 'DELETE', path: string, body?: Schema.Json) =>
    requestEngine(files.socket, {
      method,
      path: `/api/v1/machines${path}`,
      ...(body === undefined ? undefined : { body: { type: 'application/json', content: JSON.stringify(body) } })
    }).pipe(
      Effect.filterOrFail(
        ({ status }) => status >= 200 && status < 300,
        ({ status, body: said }) =>
          new ScriptError({ message: `${method} ${path} answered ${status}: ${said.toString('utf8')}` })
      ),
      Effect.map(answer => answer.body.toString('utf8'))
    )

  let made = 0

  /** Creates a machine, starts it and waits for `first` to succeed in it; it is deleted with the scope. */
  const machine = Effect.fnUntraced(function* (
    created: Readonly<Record<string, Schema.Json>>,
    first: readonly string[],
    started: Readonly<Record<string, Schema.Json>> = {}
  ) {
    const from = yield* Clock.currentTimeMillis

    const name = yield* Effect.acquireRelease(
      Effect.sync(() => `measured-${(made += 1)}`),
      name =>
        send('DELETE', `/${name}?force=true`).pipe(
          Effect.catch(({ message }) => Console.error(`Could not delete the VM ${name}: ${message}`))
        )
    )

    // Interrupted, the Engine would still finish a VM that its deletion no longer finds.
    yield* Effect.uninterruptible(send('POST', '', { name, ...created }))
    const createdAt = yield* Clock.currentTimeMillis
    yield* Effect.uninterruptible(send('POST', `/${name}/start`, started))

    const { exitCode, stderr } = yield* Effect.flatMap(
      send('POST', `/${name}/exec`, { command: first, autoStart: false }),
      Schema.decodeEffect(Executed)
    )

    if (exitCode !== 0)
      return yield* new ScriptError({ message: `${first.join(' ')} exited with ${exitCode}: ${stderr}` })

    return {
      vm: { files, name } satisfies EngineMachine,
      times: { createS: seconds(createdAt - from), startS: seconds((yield* Clock.currentTimeMillis) - createdAt) }
    }
  })

  const boot = (diskGib: number, decider?: string) =>
    machine(
      {
        ...vmSize,
        image,
        storageGb: diskGib,
        networkBackend: 'virtio-net',
        diskVolumes: ['/var/lib/docker'],
        ...closedNetwork,
        ...(decider === undefined
          ? undefined
          : { network: true, egressRules: [...closedNetwork.egressRules, { transport: 'tcp', action: 'redirect' }] })
      },
      ['kitman-environment-ready'],
      decider === undefined ? {} : { egressInterceptor: { address: decider, token: 'a'.repeat(64), mediated: true } }
    )

  // The first boot of an image unpacks it, which no later one does.
  const { said: gitVersion } = yield* during(
    'unpacking the image',
    Effect.scoped(Effect.flatMap(boot(20), ({ vm }) => run(inMachine(vm, 'git --version'))))
  )

  return {
    boot,
    /** The Git in its machines. */
    gitVersion,
    /** Starts a machine from the snapshot in the file `from`. */
    restore: (from: string) => machine({ from }, ['true']),
    /** Saves a running machine as a snapshot in `file`, and gives how long the machine stood still. */
    save: ({ name }: EngineMachine, file: string) =>
      Effect.gen(function* () {
        const { said } = yield* run([
          'curl',
          '--disable',
          '--silent',
          '--show-error',
          '--fail',
          '--unix-socket',
          files.socket,
          '--request',
          'POST',
          '--output',
          file,
          '--dump-header',
          '-',
          `http://localhost/api/v1/machines/${name}/checkpoint`
        ])

        return Number(/^x-smolvm-checkpoint-pause-ms: *(\d+)/imu.exec(said)?.[1])
      }),
    /** The memory a machine takes on this one, and the space and file entries its disk has in use. */
    room: (vm: EngineMachine) =>
      Effect.gen(function* () {
        const { pid } = yield* Effect.flatMap(send('GET', `/${vm.name}`), Schema.decodeEffect(Inspected))
        const memory = /^VmRSS:\s+(\d+)/mu.exec(yield* fs.readFileString(`/proc/${pid}/status`))?.[1]
        const { said } = yield* run(inMachine(vm, 'df -m --output=used /workspace; df --output=iused /workspace'))
        const [diskMb, entries] = Array.from(said.matchAll(/^\s*(\d+)$/gmu), ([, used]) => Number(used))

        return { vmMemoryMb: Math.round(Number(memory) / 1024), diskMb: diskMb ?? 0, entries: entries ?? 0 }
      })
  }
})

type OwnEngine = Effect.Success<ReturnType<typeof ownEngine>>

const firstStatus = (
  { run }: Runner,
  { time }: Recorder,
  where: string,
  vm: EngineMachine,
  step = 'first git status'
) =>
  time(where, step, run(inMachine(vm, `cd ${checkout} && git status --porcelain`))).pipe(
    Effect.filterOrFail(
      ({ said }) => said === '',
      ({ said }) => new ScriptError({ message: `${where}: git status is not clean: ${said.slice(0, 500)}` })
    )
  )

/** Copies the whole checkout in as one stream, saves a snapshot, starts from it twice and reads a change out. */
const measureStream = Effect.fnUntraced(function* (
  runner: Runner,
  record: Recorder,
  engine: OwnEngine,
  { work, source, diskGib }: { readonly work: string; readonly source: string; readonly diskGib: number }
) {
  const { run } = runner
  const { time } = record
  const where = 'Environment, one stream'
  const fs = yield* FileSystem.FileSystem
  const snapshot = `${yield* fs.makeTempDirectoryScoped({ directory: work, prefix: 'snapshot-' })}/checkout.checkpoint`

  yield* Effect.scoped(
    Effect.gen(function* () {
      const { vm } = yield* time(where, 'boot', engine.boot(diskGib), ({ times }) => Effect.succeed(times))

      yield* time(
        where,
        'copy the checkout in',
        Effect.andThen(run(copyIn(vm, { directory: source, entry: '.', to: checkout })), run(inMachine(vm, 'sync'))),
        () => engine.room(vm)
      )
      yield* firstStatus(runner, record, where, vm)
      yield* firstStatus(runner, record, where, vm, 'second git status')
      yield* time(where, 'save a snapshot', engine.save(vm, snapshot), pauseMs =>
        Effect.map(fs.stat(snapshot), ({ size }) => ({ pauseMs, snapshotMb: Math.round(Number(size) / 1024 ** 2) }))
      )
    })
  )

  for (const start of ['first', 'second'])
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { vm } = yield* time(
          where,
          `${start} start from the snapshot`,
          engine.restore(snapshot),
          ({ times, vm }) => Effect.map(engine.room(vm), room => ({ ...times, ...room }))
        )

        yield* firstStatus(runner, record, where, vm, `git status after the ${start} start`)

        if (start === 'first') return
        const inCheckout = (script: string) => inMachine(vm, `set -e; cd ${checkout}; ${script}`)
        yield* run(inCheckout(changeFiles))

        yield* time(
          where,
          'read the change out as a bundle',
          run([
            'bash',
            '-c',
            '"${@:2}" >"$1"',
            'bash',
            `${snapshot}.bundle`,
            ...inCheckout(`{ ${bundleChanges('/var/tmp/changed.bundle')}; } >&2; cat /var/tmp/changed.bundle`)
          ]),
          () => Effect.map(fs.stat(`${snapshot}.bundle`), ({ size }) => ({ bytes: Number(size) }))
        )
        yield* time(
          where,
          'read the change out as a tar',
          run([
            'bash',
            '-c',
            '"${@:2}" >"$1"',
            'bash',
            `${snapshot}.tar`,
            ...inCheckout(
              '{ git diff --name-only -z; git ls-files --others --exclude-standard -z; } | tar --null -cf - -T -'
            )
          ]),
          () => Effect.map(fs.stat(`${snapshot}.tar`), ({ size }) => ({ bytes: Number(size) }))
        )
      })
    )
})

/** Copies only `.git` in and checks out inside. */
const measureGitDirectory = Effect.fnUntraced(function* (
  runner: Runner,
  record: Recorder,
  engine: OwnEngine,
  { repository, diskGib }: { readonly repository: string; readonly diskGib: number }
) {
  const { run } = runner
  const where = 'Environment, .git and a checkout inside'
  const { vm } = yield* engine.boot(diskGib)

  yield* record.time(
    where,
    'copy .git in and check out',
    Effect.all([
      run(copyIn(vm, { directory: repository, entry: '.git', to: checkout })),
      run(checkOutInside(vm, checkout))
    ]),
    ([copied, checkedOut]) =>
      Effect.map(engine.room(vm), room => ({ copyS: copied.seconds, checkoutS: checkedOut.seconds, ...room }))
  )
  yield* firstStatus(runner, record, where, vm)
})

/** Clones `repository` from this machine's Git server, prints the most memory Git's processes had together in KiB. */
const cloneInside = (repository: string) => `( while :; do
  awk '/^Name/ { name = $2 } /^VmRSS/ && name == "git" { used += $2 } END { print used + 0 }' /proc/[0-9]*/status 2>/dev/null
  sleep 1
done >/var/tmp/git-memory ) &
sampler=$!
git clone --quiet --no-checkout 'git://${gitServer}/${repository}' ${checkout}
cloned=$?
kill $sampler
sort -n /var/tmp/git-memory | tail -1
exit $cloned`

/** Serves the clones in `work` to this machine alone, on the port it gives. */
const serveGit = Effect.fnUntraced(function* ({ env, run }: Runner, work: string, name: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const port = yield* freePort

  yield* spawner.spawn(
    ChildProcess.make(
      'git',
      ['daemon', '--listen=127.0.0.1', `--port=${port}`, `--base-path=${work}`, '--export-all', '--reuseaddr'],
      { env, extendEnv: false, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }
    )
  )
  yield* run(['git', 'ls-remote', `git://127.0.0.1:${port}/${name}`, 'HEAD']).pipe(
    Effect.retry(Schedule.spaced('200 millis').pipe(Schedule.upTo({ duration: '10 seconds' })))
  )

  return port
})

/** Clones inside, from a Git server on this machine. */
const measureClone = Effect.fnUntraced(function* (
  runner: Runner,
  record: Recorder,
  engine: OwnEngine,
  { work, repository, diskGib }: { readonly work: string; readonly repository: string; readonly diskGib: number }
) {
  const { run } = runner
  const where = 'Environment, a clone inside'
  const name = repository.slice(work.length + 1)
  const port = yield* serveGit(runner, work, name)
  const { address } = yield* egressDeciderTo({ destination: gitServer, port })
  const { vm } = yield* engine.boot(diskGib, address)

  yield* record.time(
    where,
    'clone and check out',
    Effect.all([run(inMachine(vm, cloneInside(name))), run(checkOutInside(vm, checkout))]),
    ([cloned, checkedOut]) =>
      Effect.map(engine.room(vm), room => ({
        cloneS: cloned.seconds,
        checkoutS: checkedOut.seconds,
        gitMemoryMb: Math.round(Number(cloned.said) / 1024),
        ...room
      }))
  )
  yield* firstStatus(runner, record, where, vm)
})

/** Starts four times from a snapshot of a VM with each of `sizes` GiB of files. Only the first start unpacks it. */
const measureSizes = Effect.fnUntraced(function* (
  { run }: Runner,
  { time }: Recorder,
  engine: OwnEngine,
  options: {
    readonly work: string
    readonly where: string
    readonly sizes: readonly number[]
    readonly emptyCache: boolean
  }
) {
  const { work, where, sizes, emptyCache } = options
  const fs = yield* FileSystem.FileSystem

  for (const gib of sizes)
    yield* Effect.scoped(
      Effect.gen(function* () {
        const snapshot = `${yield* fs.makeTempDirectoryScoped({ directory: work, prefix: 'size-' })}/size.checkpoint`

        yield* Effect.scoped(
          Effect.gen(function* () {
            const { vm } = yield* engine.boot(
              Math.max(sizeSeriesDisk.leastGib, Math.ceil(gib) + sizeSeriesDisk.spareGib)
            )

            const bytes = Math.round(gib * 1024 ** 3)

            // Noise, as a snapshot leaves out empty blocks and packs of Git compress no further.
            if (bytes > 0)
              yield* during(
                `writing ${gib} GiB`,
                run(
                  inMachine(
                    vm,
                    `openssl enc -aes-256-ctr -pass pass:kitman -nosalt </dev/zero 2>/dev/null | head -c ${bytes} >/workspace/noise && sync`
                  )
                )
              )

            if (emptyCache) yield* run(inMachine(vm, 'sync && echo 3 >/proc/sys/vm/drop_caches', { user: 'root' }))
            yield* time(where, `save ${gib} GiB`, engine.save(vm, snapshot), pauseMs =>
              Effect.map(fs.stat(snapshot), ({ size }) => ({
                pauseMs,
                snapshotMb: Math.round(Number(size) / 1024 ** 2)
              }))
            )
          })
        )

        for (const start of ['first start', 'later starts', 'later starts', 'later starts'])
          yield* Effect.scoped(
            time(where, `${start} from ${gib} GiB`, engine.restore(snapshot), ({ times }) => Effect.succeed(times))
          )
      })
    )
})

const main = Effect.gen(function* () {
  const flags = flagsOf(process.argv.slice(2))

  if (flags === undefined) return yield* new ScriptError({ message: usage })
  const obstacle = yield* environmentObstacle()

  if (obstacle !== undefined) return yield* new ScriptError({ message: `Nothing can be measured: ${obstacle}` })

  const fs = yield* FileSystem.FileSystem
  const kept = yield* downloads
  yield* fs.makeDirectory(kept, { recursive: true })
  // Not in /tmp, which is often held in memory.
  const work = yield* fs.makeTempDirectoryScoped({ directory: kept, prefix: 'measure-' })
  const home = `${work}/home`
  yield* fs.makeDirectory(home)

  // Programs of a version manager in the user's home directory do not run without it.
  const own = `${yield* Config.String('HOME')}/`
  const path = (yield* Config.String('PATH')).split(':').filter(entry => !entry.startsWith(own))
  const runner = makeRun(home, path.join(':'))
  const { git, run } = runner
  const record = makeRecord()
  const { rounds, sizes, diskGib } = flags

  const repository = `${work}/repository`
  const from = flags.repository.startsWith('https:') ? flags.repository : (yield* Path.Path).resolve(flags.repository)
  yield* during('cloning the repository', run(['git', 'clone', '--quiet', from, repository]))

  const said = (...args: readonly string[]) => Effect.map(git(repository, ...args), ran => ran.said)
  const files = (yield* said('ls-files')).split('\n').length
  const history = /^size-pack: (.*)$/mu.exec(yield* said('count-objects', '-vH'))?.[1]
  yield* Console.log(
    `${yield* said('rev-parse', 'HEAD')}: ${files} files, ${history} of history
smolvm ${pinnedEngine.version}, ${yield* said('--version')}, Linux ${release()} ${process.arch}, ${cpus().length} threads, ${Math.round(totalmem() / 1024 ** 3)} GiB
VMs of ${vmSize.cpus} processors, ${vmSize.memoryMb} MiB and a disk of ${diskGib} GiB`
  )

  yield* measureToday(runner, record, { work, repository, rounds })

  const engineFiles = yield* engineFilesWithKeptDownload(work)
  yield* during('fetching smolvm', installEngineVersion(engineFiles))
  const image = environmentImageArchive(engineFiles)
  yield* during(
    'building the image',
    runCommand(`${import.meta.dir}/platform-images.sh`, ['archive', image], {
      timeout: '30 minutes',
      // Its base image is public.
      env: { DOCKER_CONFIG: `${home}/docker` }
    })
  )

  yield* Effect.scoped(
    Effect.gen(function* () {
      const engine = yield* ownEngine(runner, work, image)
      yield* Console.log(`In the VMs: ${engine.gitVersion}`)
      // A checkout with a .git of its own, as check-run copies it.
      const source = `${work}/source`
      yield* during('preparing the checkout', run(['git', 'clone', '--quiet', repository, source]))

      for (let round = 1; round <= rounds; round += 1) {
        yield* Console.log(`Environments, round ${round} of ${rounds}`)
        yield* Effect.scoped(measureStream(runner, record, engine, { work, source, diskGib }))
        yield* Effect.scoped(measureGitDirectory(runner, record, engine, { repository, diskGib }))
        yield* Effect.scoped(measureClone(runner, record, engine, { work, repository, diskGib }))
      }
    })
  )

  for (const { where, emptyCache, options } of [
    { where: 'sizes, cache emptied', emptyCache: true, options: [] },
    { where: 'sizes, cache kept, lazy disks', emptyCache: false, options: ['--lazy-disks'] }
  ])
    if (sizes.length > 0)
      yield* Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* ownEngine(runner, work, image, options)
          yield* measureSizes(runner, record, engine, { work, where, sizes, emptyCache })
        })
      )

  yield* Console.log(`\n${record.table()}`)
}).pipe(Effect.scoped)

if (import.meta.main) runScript(saysItRuns(main))

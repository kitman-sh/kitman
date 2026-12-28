import { describe, expect, it, vi } from '@effect/vitest'
// The CLI loads it on first use, which would run while the test clock moves.
import { hostname } from 'node:os'
import { runnerSliceName } from '@kitman/agent-runtime'
import { makeFakeHerdrCore } from '@kitman/agent-runtime/herdr-core-connection.test-support'
import { type RunnerPriority } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as PlatformError from 'effect/PlatformError'
import * as Schema from 'effect/Schema'
import { RunnerDockerDaemon, RunnerProcCgroupFile, RunnerMachine, type RunnerMachineValue } from './commands'
import { ServiceManager } from './init'
import {
  apiUrl,
  storeRunnerCredential,
  withSettings,
  createRunnerStartWork,
  scopedMachine,
  onCore,
  fakeKitman,
  fakeRunnerRpc
} from './runner-start.test-support'
import { cliTest, fakeServiceManager, makeDir, plainMachine, readText, writeText } from './test-support'

const AppliedPriority = Schema.Struct({
  appliedSettings: Schema.Struct({
    priority: Schema.optionalKey(Schema.String),
    priorityNotApplied: Schema.optionalKey(Schema.String)
  })
})

const { work, start } = createRunnerStartWork()

const importKey = crypto.subtle.importKey.bind(crypto.subtle)

const sign = crypto.subtle.sign.bind(crypto.subtle)

vi.spyOn(crypto.subtle, 'importKey').mockImplementation((...args: Parameters<typeof importKey>) =>
  work.during(importKey(...args))
)

vi.spyOn(crypto.subtle, 'sign').mockImplementation((...args) => work.during(sign(...args)))

describe('kitman runner start on herdr-core with systemd', () => {
  it.live('takes a Priority change from a heartbeat at once, and reports the Priority its slice carries', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const priorities: RunnerPriority[] = []
        const core = makeFakeHerdrCore()
        yield* storeRunnerCredential

        const rpc = yield* fakeRunnerRpc(undefined)
        // Its startup heartbeats read normal; each later one reads background.
        const kitman = fakeKitman(withSettings(nth => ({ priority: nth <= 2 ? 'normal' : 'background' })))

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, rpc.open).pipe(
            onCore(core),
            Effect.provideService(RunnerMachine, Effect.succeed(scopedMachine(priorities)))
          )
        )

        const applied = () =>
          kitman.calls.flatMap(call =>
            Option.match(Schema.decodeUnknownOption(AppliedPriority)(call.body), {
              onNone: () => [],
              onSome: body => [body.appliedSettings]
            })
          )

        const background = () => applied().find(settings => settings.priority === 'background')

        yield* Effect.sleep('100 millis').pipe(Effect.repeat({ until: () => background() !== undefined, times: 400 }))

        yield* Fiber.interrupt(runner)

        expect(applied()[0]?.priority).toBe('normal')
        expect(background()).toBeDefined()
        expect(priorities).toEqual(['normal', 'background'])
      })
    )
  )

  const SliceReport = Schema.Struct({
    problems: Schema.Array(Schema.Struct({ code: Schema.String })),
    appliedSettings: Schema.Struct({
      outsideSlice: Schema.optionalKey(Schema.Boolean),
      containersOutsideSlice: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            replicaId: Schema.String,
            replicaName: Schema.String,
            outside: Schema.Array(Schema.Struct({ containers: Schema.String, reason: Schema.String }))
          })
        )
      )
    })
  })

  const userManager = '0::/user.slice/user-1000.slice/user@1000.service'

  const placements = [
    {
      runs: 'as its service outside its slice',
      cgroup: `${userManager}/app.slice/kitman-runner-runner-1.service`,
      problem: true,
      outsideSlice: false
    },
    {
      runs: 'as its service in its slice',
      cgroup: `${userManager}/${runnerSliceName('runner-1')}/kitman-runner-runner-1.service`,
      problem: false,
      outsideSlice: false
    },
    { runs: 'from a terminal', cgroup: `${userManager}/app.slice/app-term.scope`, problem: false, outsideSlice: true }
  ]

  describe('with a systemd user manager', () => {
    for (const { runs, cgroup, problem, outsideSlice } of placements)
      it.live(
        `started ${runs}, it reports ${problem ? 'service_outside_slice' : 'no Problem'}${outsideSlice ? ', and that it runs outside its slice' : ''}`,
        () =>
          cliTest(home =>
            Effect.gen(function* () {
              const file = `${home}/cgroup`
              yield* writeText(file, `${cgroup}\n`)
              const core = makeFakeHerdrCore()
              yield* storeRunnerCredential

              const rpc = yield* fakeRunnerRpc(undefined)
              const kitman = fakeKitman(withSettings(() => ({})))

              const runner = yield* Effect.forkChild(
                start(kitman.fetch, rpc.open).pipe(
                  onCore(core),
                  Effect.provideService(RunnerMachine, Effect.succeed(scopedMachine())),
                  Effect.provideService(RunnerProcCgroupFile, file)
                )
              )

              const reported = () =>
                kitman.calls.flatMap(({ route, body }) =>
                  route === 'POST /v1/runners/runner-1/heartbeat'
                    ? Option.toArray(Schema.decodeUnknownOption(SliceReport)(body))
                    : []
                )

              yield* Effect.sleep('100 millis').pipe(Effect.repeat({ until: () => reported().length > 0, times: 400 }))
              yield* Fiber.interrupt(runner)

              const [first] = reported()

              expect(first?.problems.some(each => each.code === 'service_outside_slice')).toBe(problem)
              expect(first?.appliedSettings.outsideSlice === true).toBe(outsideSlice)
            })
          )
      )

    const ownSlice = runnerSliceName('runner-1')
    const unitName = 'kitman-runner-runner-1.service'
    const restart = `systemctl --user restart ${unitName}`
    const runsIn = (slice: string) => `ControlGroup=${userManager.slice('0::'.length)}/${slice}/${unitName}\n`

    const installedBeforeSlices = (home: string) =>
      [
        '[Unit]',
        'Description=Kitman Runner runner-1',
        '',
        '[Service]',
        `ExecStart=${home}/.local/bin/kitman runner start runner-1 --api-url ${apiUrl}`,
        'Environment=HTTPS_PROXY=http://proxy.test:3128',
        'Restart=always',
        '',
        '[Install]',
        'WantedBy=default.target',
        ''
      ].join('\n')

    const namingItsSlice = (home: string) =>
      [
        '[Unit]',
        'Description=Kitman Runner',
        '',
        '[Service]',
        `Slice=${ownSlice}`,
        `ExecStart=${home}/.local/bin/kitman runner start runner-1`,
        ''
      ].join('\n')

    const ProblemFixes = Schema.Struct({
      problems: Schema.Array(Schema.Struct({ code: Schema.String, fix: Schema.String }))
    })

    /**
     * `kitman runner start` as its service outside its slice, its unit file `unit`, systemd showing `shown` for it, until
     * it restarts that service or reports a Problem.
     */
    const startOutsideSlice = (
      home: string,
      options: {
        readonly unit?: string
        readonly shown: string
        readonly active?: boolean
        readonly machine?: RunnerMachineValue
        readonly probe?: (command: string, args: readonly string[]) => Effect.Effect<boolean>
        /** Its unit's directory refuses new files, even to root. */
        readonly locked?: boolean
        /** The file systemd loaded its unit from; its own unit file by default. */
        readonly fragment?: string
      }
    ) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const cgroupFile = `${home}/cgroup`
        const unitDirectory = `${home}/.config/systemd/user`
        const unitFile = `${unitDirectory}/${unitName}`

        yield* writeText(cgroupFile, `${placements[0]?.cgroup}\n`)
        yield* makeDir(unitDirectory, { recursive: true })

        if (options.unit !== undefined) yield* writeText(unitFile, options.unit)

        const runnerFs: FileSystem.FileSystem =
          options.locked === true
            ? {
                ...fs,
                writeFileString: (path, data, writeOptions) =>
                  path.startsWith(`${unitDirectory}/`)
                    ? Effect.fail(
                        PlatformError.badArgument({
                          module: 'FileSystem',
                          method: 'writeFileString',
                          description: `${path} is read-only`
                        })
                      )
                    : fs.writeFileString(path, data, writeOptions)
              }
            : fs

        const services = fakeServiceManager('linux')

        if (options.active === true) yield* services.manager.run('systemctl', ['--user', 'restart', unitName])

        services.shown.set(unitName, `FragmentPath=${options.fragment ?? unitFile}\n${options.shown}`)
        services.calls.length = 0
        const core = makeFakeHerdrCore()
        yield* storeRunnerCredential

        const rpc = yield* fakeRunnerRpc(undefined)
        const kitman = fakeKitman(options.probe === undefined ? withSettings(() => ({})) : undefined)

        const problems = () =>
          kitman.calls.flatMap(({ route, body }) =>
            route === 'POST /v1/runners/runner-1/heartbeat'
              ? Option.toArray(Schema.decodeUnknownOption(ProblemFixes)(body)).flatMap(each => each.problems)
              : []
          )

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, rpc.open, options.probe).pipe(
            onCore(core),
            Effect.provideService(RunnerMachine, Effect.succeed(options.machine ?? scopedMachine())),
            Effect.provideService(RunnerProcCgroupFile, cgroupFile),
            Effect.provideService(ServiceManager, services.manager),
            Effect.provideService(FileSystem.FileSystem, runnerFs)
          )
        )

        yield* Effect.sleep('100 millis').pipe(
          Effect.repeat({ until: () => services.calls.includes(restart) || problems().length > 0, times: 400 })
        )
        yield* Fiber.interrupt(runner)

        return {
          calls: services.calls,
          files: yield* fs.readDirectory(unitDirectory),
          unit: options.unit === undefined ? undefined : yield* readText(unitFile),
          outsideSlice: problems().find(each => each.code === 'service_outside_slice')
        }
      })

    const machines = [
      { machine: 'a systemd user manager', value: scopedMachine() },
      { machine: 'no systemd user manager it can scope Steps with', value: plainMachine }
    ]

    for (const { machine, value } of machines)
      it.live(
        `on a machine with ${machine}, started as the service it was installed as before it had a slice, it moves that service into its slice`,
        () =>
          cliTest(home =>
            Effect.gen(function* () {
              const started = yield* startOutsideSlice(home, {
                unit: installedBeforeSlices(home),
                shown: `Slice=${ownSlice}\n${runsIn('app.slice')}`,
                active: true,
                machine: value
              })

              expect(started.unit).toBe(
                installedBeforeSlices(home)
                  .replace('[Service]\n', `[Service]\nSlice=${ownSlice}\n`)
                  .replace('Restart=always\n', 'Restart=always\nTimeoutStopSec=infinity\n')
              )
              expect(started.calls).toEqual([
                expect.stringContaining(' show '),
                'systemctl --user daemon-reload',
                expect.stringContaining(' show '),
                'systemctl --user daemon-reload',
                expect.stringContaining(' show '),
                restart
              ])
            })
          )
      )

    it.live('a personal Runner with no sandbox it can run still moves its service into its slice before it stops', () =>
      cliTest(home =>
        Effect.gen(function* () {
          const started = yield* startOutsideSlice(home, {
            unit: installedBeforeSlices(home),
            shown: `Slice=${ownSlice}\n`,
            probe: () => Effect.succeed(false)
          })

          expect(started.calls).toContain(restart)
        })
      )
    )

    it.live(
      'started as its service outside its slice with no unit it can read, it reports service_outside_slice and the command that moves it',
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const started = yield* startOutsideSlice(home, { shown: `Slice=${ownSlice}\n` })

            expect(started.outsideSlice?.fix).toContain('kitman runner install --runner runner-1')
            expect(started.calls).toEqual([])
          })
        )
    )

    it.live(
      'started as its service outside its slice when it cannot write its unit, it keeps that unit whole and reports service_outside_slice',
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const started = yield* startOutsideSlice(home, {
              unit: installedBeforeSlices(home),
              shown: `Slice=${ownSlice}\n`,
              locked: true
            })

            expect(started.unit).toBe(installedBeforeSlices(home))
            expect(started.files).toEqual([unitName])
            expect(started.outsideSlice?.fix).toContain('kitman runner install --runner runner-1')
            expect(started.calls).not.toContain('systemctl --user daemon-reload')
          })
        )
    )

    it.live(
      'started outside its slice while its unit names that slice, which systemd loaded without restarting it, it restarts onto it',
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const started = yield* startOutsideSlice(home, {
              unit: namingItsSlice(home),
              shown: `NeedDaemonReload=no\nSlice=${ownSlice}\n${runsIn('app.slice')}`,
              active: true
            })

            expect(started.calls).toEqual([
              expect.stringContaining(' show '),
              'systemctl --user daemon-reload',
              expect.stringContaining(' show '),
              restart
            ])
          })
        )
    )

    it.live(
      'started outside its slice while its unit names that slice and systemd has not reloaded it, it reloads and restarts onto it',
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const started = yield* startOutsideSlice(home, {
              unit: namingItsSlice(home),
              shown: `NeedDaemonReload=yes\nSlice=${ownSlice}\n${runsIn('app.slice')}`,
              active: true
            })

            expect(started.calls).toContain('systemctl --user daemon-reload')
            expect(started.calls.at(-1)).toBe(restart)
          })
        )
    )

    it.live(
      'started outside its slice while systemd says it runs in it, it reports service_outside_slice rather than claiming it moved',
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const started = yield* startOutsideSlice(home, {
              unit: namingItsSlice(home),
              shown: `NeedDaemonReload=no\nSlice=${ownSlice}\n${runsIn(ownSlice)}`,
              active: true
            })

            expect(started.outsideSlice).toBeDefined()
            expect(started.calls).not.toContain(restart)
          })
        )
    )

    const strangers = [
      {
        unit: 'loaded from another file than the one Kitman writes',
        definition: installedBeforeSlices,
        fragment: () => `/etc/systemd/user/${unitName}`
      },
      {
        unit: 'a person wrote',
        definition: (home: string) =>
          installedBeforeSlices(home).replace('Description=Kitman Runner runner-1', 'Description=My Runner'),
        fragment: (home: string) => `${home}/.config/systemd/user/${unitName}`
      },
      {
        unit: 'that starts it by a script',
        definition: (home: string) =>
          installedBeforeSlices(home).replace(/^ExecStart=.*$/mu, 'ExecStart=/opt/start-runner.sh'),
        fragment: (home: string) => `${home}/.config/systemd/user/${unitName}`
      }
    ]

    for (const { unit, definition, fragment } of strangers)
      it.live(
        `started outside its slice as a service ${unit}, it leaves that unit as it is and reports service_outside_slice`,
        () =>
          cliTest(home =>
            Effect.gen(function* () {
              const started = yield* startOutsideSlice(home, {
                unit: definition(home),
                shown: `NeedDaemonReload=no\nSlice=app.slice\n${runsIn('app.slice')}`,
                active: true,
                fragment: fragment(home)
              })

              expect(started.unit).toBe(definition(home))
              expect(started.outsideSlice?.fix).toContain('kitman runner install --runner runner-1')
              expect(started.calls).toEqual([expect.stringContaining(' show '), expect.stringContaining(' show ')])
            })
          )
      )

    const overrides = [
      { unit: 'already naming its slice', definition: namingItsSlice },
      { unit: 'installed before it had a slice', definition: installedBeforeSlices }
    ]

    for (const { unit, definition } of overrides)
      it.live(
        `started outside its slice with a unit ${unit} that a drop-in overrides, it reports the drop-in to fix and does not restart`,
        () =>
          cliTest(home =>
            Effect.gen(function* () {
              const started = yield* startOutsideSlice(home, {
                unit: definition(home),
                shown: `NeedDaemonReload=no\nSlice=app.slice\n${runsIn('app.slice')}`,
                active: true
              })

              expect(started.unit).toContain(`[Service]\nSlice=${ownSlice}\n`)
              expect(started.unit).toContain('TimeoutStopSec=infinity\n')
              expect(started.outsideSlice?.fix).toContain(`systemctl --user cat ${unitName}`)
              expect(started.calls).not.toContain(restart)
            })
          )
      )

    /**
     * `kitman runner start` as its service, its unit file `unit`, until it registers its replica: in its slice, or with the
     * `/proc/self/cgroup` `cgroup` and systemd showing `shown` beside its fragment.
     */
    const startAsService = (
      home: string,
      unit: string,
      options: { readonly cgroup?: string; readonly shown?: string } = {}
    ) =>
      Effect.gen(function* () {
        const cgroupFile = `${home}/cgroup`
        const unitFile = `${home}/.config/systemd/user/${unitName}`

        yield* writeText(cgroupFile, `${options.cgroup ?? placements[1]?.cgroup}\n`)
        yield* makeDir(`${home}/.config/systemd/user`, { recursive: true })
        yield* writeText(unitFile, unit)

        const services = fakeServiceManager('linux')
        yield* services.manager.run('systemctl', ['--user', 'restart', unitName])
        services.shown.set(
          unitName,
          `FragmentPath=${unitFile}\n${options.shown ?? `Slice=${ownSlice}\n${runsIn(ownSlice)}`}`
        )
        services.calls.length = 0
        const core = makeFakeHerdrCore()
        yield* storeRunnerCredential

        const rpc = yield* fakeRunnerRpc(undefined)
        const kitman = fakeKitman(withSettings(() => ({})))

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, rpc.open).pipe(
            onCore(core),
            Effect.provideService(RunnerMachine, Effect.succeed(scopedMachine())),
            Effect.provideService(RunnerProcCgroupFile, cgroupFile),
            Effect.provideService(ServiceManager, services.manager)
          )
        )

        // It looks at its unit after its first heartbeat, so one that has only sent that may not have changed it yet.
        yield* Effect.sleep('100 millis').pipe(
          Effect.repeat({
            until: () => kitman.calls.some(({ route }) => route === 'POST /v1/runners/runner-1/replicas'),
            times: 400
          })
        )
        yield* Fiber.interrupt(runner)

        return { calls: services.calls, unit: yield* readText(unitFile) }
      })

    const withStopTimeout = (unit: string) => unit.replace(/\n$/u, '\nTimeoutStopSec=infinity\n')

    it.live(
      'started as its service in its slice from a unit with no stop timeout, it gives that unit one systemd never kills it on, without restarting',
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const started = yield* startAsService(home, namingItsSlice(home))

            expect(started.unit).toBe(withStopTimeout(namingItsSlice(home)))
            expect(started.calls).toContain('systemctl --user daemon-reload')
            expect(started.calls).not.toContain(restart)
          })
        )
    )

    it.live(
      'started as its service in its slice from a unit that sets its own stop timeout, it leaves that unit as it is',
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const unit = namingItsSlice(home).replace('[Service]\n', '[Service]\nTimeoutStopSec=2h\n')
            const started = yield* startAsService(home, unit)

            expect(started.unit).toBe(unit)
            expect(started.calls).not.toContain('systemctl --user daemon-reload')
          })
        )
    )

    it.live(
      'started from a unit that has its stop timeout but that systemd has not loaded since, it reloads it without restarting',
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const unit = withStopTimeout(namingItsSlice(home))

            const started = yield* startAsService(home, unit, {
              shown: `NeedDaemonReload=yes\nSlice=${ownSlice}\n${runsIn(ownSlice)}`
            })

            expect(started.unit).toBe(unit)
            expect(started.calls).toContain('systemctl --user daemon-reload')
            expect(started.calls).not.toContain(restart)
          })
        )
    )

    it.live(
      'started from a unit whose continued assignment names a TimeoutStopSec variable, it still gives the unit its stop timeout',
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const unit = namingItsSlice(home).replace(
              '[Service]\n',
              '[Service]\nEnvironment=FIRST=1 \\\n  TimeoutStopSec=5\n'
            )

            const started = yield* startAsService(home, unit)

            expect(started.unit).toBe(withStopTimeout(unit))
          })
        )
    )

    const unplaced = [
      { systemd: 'runs this process as it', mainPid: process.pid, gets: true },
      { systemd: 'runs another process as it', mainPid: process.pid + 1, gets: false }
    ]

    for (const { systemd, mainPid, gets } of unplaced)
      it.live(
        `started with no cgroup v2 placement while systemd ${systemd}, it ${gets ? 'gives' : 'leaves'} its unit ${gets ? 'a' : 'without a'} stop timeout`,
        () =>
          cliTest(home =>
            Effect.gen(function* () {
              const started = yield* startAsService(home, namingItsSlice(home), {
                cgroup: '1:name=systemd:/',
                shown: `MainPID=${mainPid}\nSlice=${ownSlice}\n`
              })

              expect(started.unit).toBe(gets ? withStopTimeout(namingItsSlice(home)) : namingItsSlice(home))
              expect(started.calls.includes('systemctl --user daemon-reload')).toBe(gets)
              expect(started.calls).not.toContain(restart)
            })
          )
      )

    const daemons = [
      {
        daemon: 'root',
        rootless: false,
        outside: [
          {
            containers: 'The Docker containers its Steps and checks start',
            reason: expect.stringContaining('system.slice/docker.service')
          }
        ]
      },
      {
        daemon: "its user's rootless",
        rootless: true,
        outside: [
          { containers: expect.stringContaining('BuildKit'), reason: expect.any(String) },
          { containers: expect.stringContaining('buildx builder'), reason: expect.any(String) },
          { containers: expect.stringContaining('starts again'), reason: expect.any(String) }
        ]
      }
    ]

    for (const { daemon, rootless, outside } of daemons)
      it.live(
        `under ${daemon} Docker, it reports ${rootless ? 'only what Docker cannot put in its slice' : 'its containers outside its slice, and why'}`,
        () =>
          cliTest(home =>
            Effect.gen(function* () {
              const file = `${home}/cgroup`
              yield* writeText(file, `${placements[1]?.cgroup}\n`)
              const core = makeFakeHerdrCore()
              yield* storeRunnerCredential

              const rpc = yield* fakeRunnerRpc(undefined)
              const kitman = fakeKitman(withSettings(() => ({})))

              const runner = yield* Effect.forkChild(
                start(kitman.fetch, rpc.open).pipe(
                  onCore(core),
                  Effect.provideService(RunnerProcCgroupFile, file),
                  Effect.provideService(RunnerMachine, Effect.succeed(scopedMachine())),
                  Effect.provideService(RunnerDockerDaemon, {
                    kind: 'daemon',
                    daemon: { cgroupDriver: 'systemd', cgroupVersion: '2', rootless, name: hostname() },
                    socket: '/run/user/1000/docker.sock',
                    socketOwner: process.getuid?.()
                  })
                )
              )

              const reported = () =>
                kitman.calls.flatMap(({ route, body }) =>
                  route === 'POST /v1/runners/runner-1/heartbeat'
                    ? Option.toArray(Schema.decodeUnknownOption(SliceReport)(body))
                    : []
                )

              yield* Effect.sleep('100 millis').pipe(Effect.repeat({ until: () => reported().length > 0, times: 400 }))
              yield* Fiber.interrupt(runner)

              const [first] = reported()

              expect(first, 'a heartbeat with its applied settings').toBeDefined()
              expect(first?.appliedSettings.containersOutsideSlice).toEqual([
                { replicaId: expect.any(String), replicaName: expect.any(String), outside }
              ])
            })
          )
      )
  })
})

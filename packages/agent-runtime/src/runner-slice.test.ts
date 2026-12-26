import { describe, expect, it } from '@effect/vitest'
import * as BunServices from '@effect/platform-bun/BunServices'
import type { RunnerPriority } from '@kitman/core'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runCommand } from './command'
import {
  applyRunnerPriority,
  containersOutsideSlice,
  dockerDaemonCgroups,
  dockerEndpointOf,
  type DockerProbe,
  makeRunnerContainers,
  reachedRootDockerSocket,
  type RunnerContainerOptions,
  runnerContainerPlacement,
  runnerServiceOutsideSlice,
  runnerSliceCgroup,
  runnerSliceName,
  runnerSlicePlacement,
  runnerSystemSliceName
} from './runner-slice'

const systemdScopesRun =
  process.platform === 'linux' &&
  (await Effect.runPromise(
    runCommand('systemd-run', ['--user', '--scope', '--quiet', '--collect', '--', 'true']).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
      Effect.provide(BunServices.layer)
    )
  ))

// A detached `sleep 30`; its pid.
const startsDetachedSleep =
  "const c = require('node:child_process').spawn('sleep', ['30'], { detached: true, stdio: 'ignore' }); c.unref(); console.log(c.pid)"

const runnerId = '01a23d8f-ecad-7719-a646-cfe41e10d7ac'

const slice = runnerSliceName(runnerId)

describe("A Runner's slice", () => {
  it('is named kitman-runner-<id> as systemd-escape writes it, so it sits beside app.slice and not in kitman.slice', () => {
    expect(slice).toBe('kitman\\x2drunner\\x2d01a23d8f\\x2decad\\x2d7719\\x2da646\\x2dcfe41e10d7ac.slice')
  })

  it("places a Runner by its process's cgroup: in its slice, as its service outside it, or outside its service", () => {
    const service = `kitman-runner-${runnerId}.service`
    const user = '0::/user.slice/user-1000.slice/user@1000.service'

    expect(runnerSlicePlacement(`${user}/${slice}/${service}\n`, runnerId)).toBe('in_slice')
    expect(runnerSlicePlacement(`${user}/app.slice/${service}\n`, runnerId)).toBe('service_outside_slice')
    expect(runnerSlicePlacement(`${user}/app.slice/vte-spawn-1.scope\n`, runnerId)).toBe('outside_service')
    expect(runnerSlicePlacement(`${user}/app.slice/kitman-runner-other.service\n`, runnerId)).toBe('outside_service')
    expect(runnerSlicePlacement(undefined, runnerId)).toBeUndefined()
  })

  it('finds its cgroup from its service in it, or beside the user manager it runs under, and none outside both', () => {
    const service = `kitman-runner-${runnerId}.service`
    const user = 'user.slice/user-1000.slice/user@1000.service'

    expect(runnerSliceCgroup(`0::/${user}/${slice}/${service}\n`)).toBe(`${user}/${slice}`)
    expect(runnerSliceCgroup(`0::/${user}/app.slice/vte-spawn-1.scope\n`, runnerId)).toBe(`${user}/${slice}`)
    expect(runnerSliceCgroup(`0::/${user}/app.slice/vte-spawn-1.scope\n`)).toBeUndefined()
    expect(runnerSliceCgroup('0::/system.slice/kitman.service\n', runnerId)).toBeUndefined()
    expect(runnerSliceCgroup(undefined, runnerId)).toBeUndefined()
  })

  it('names kitman runner install as the fix for a service outside its slice', () => {
    expect(runnerServiceOutsideSlice(runnerId)).toMatchObject({
      code: 'service_outside_slice',
      fix: expect.stringContaining(`kitman runner install --runner ${runnerId}`)
    })
  })

  it('is not given a Priority without a systemd user manager or off Linux, and says why', () =>
    Effect.gen(function* () {
      expect(yield* applyRunnerPriority(runnerId, 'background', { scoped: false, platform: 'linux' })).toEqual({
        priority: 'normal',
        notApplied: expect.stringContaining('no systemd user manager')
      })
      expect(yield* applyRunnerPriority(runnerId, 'background', { scoped: true, platform: 'darwin' })).toEqual({
        priority: 'normal',
        notApplied: expect.stringContaining('only on Linux')
      })
    }).pipe(Effect.provide(BunServices.layer), Effect.runPromise))

  it('reports the Priority it last applied, or none, when systemctl fails', () =>
    Effect.gen(function* () {
      const real = yield* ChildProcessSpawner.ChildProcessSpawner
      // Every systemctl it runs fails.
      const failing = ChildProcessSpawner.make(() => real.spawn(ChildProcess.make('false', [])))

      const apply = (priority: RunnerPriority, inEffect?: RunnerPriority) =>
        applyRunnerPriority(runnerId, priority, {
          scoped: true,
          platform: 'linux',
          ...(inEffect === undefined ? undefined : { inEffect })
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, failing))

      expect(yield* apply('normal', 'background')).toEqual({
        priority: 'background',
        notApplied: expect.stringContaining('set-property')
      })
      expect(yield* apply('background')).toEqual({ notApplied: expect.stringContaining('set-property') })
    }).pipe(Effect.provide(BunServices.layer), Effect.runPromise))

  describe.skipIf(!systemdScopesRun)('with a systemd user manager', () => {
    const testRunner = 'runner-priority-test'
    const testSlice = runnerSliceName(testRunner)

    const cpuWeight = runCommand('systemctl', ['--user', 'show', '--property=CPUWeight', '--value', testSlice]).pipe(
      Effect.map(value => value.trim())
    )

    it.live('runs background on idle CPU weight, covering a Step already running, and normal resets it', () =>
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.ignore(runCommand('systemctl', ['--user', 'stop', testSlice])).pipe(
            Effect.andThen(Effect.ignore(runCommand('systemctl', ['--user', 'revert', testSlice])))
          )
        )

        // A Step already running in the slice.
        const unit = `kitman-step-priority-${process.pid}.scope`

        const pid = (yield* runCommand('systemd-run', [
          '--user',
          '--scope',
          '--quiet',
          '--collect',
          `--unit=${unit}`,
          `--slice=${testSlice}`,
          '--',
          process.execPath,
          '-e',
          startsDetachedSleep
        ])).trim()

        yield* Effect.addFinalizer(() => Effect.ignore(runCommand('systemctl', ['--user', 'stop', unit])))

        expect(yield* applyRunnerPriority(testRunner, 'background', { scoped: true })).toEqual({
          priority: 'background'
        })
        expect(yield* cpuWeight).toBe('idle')

        const stepSlice = (yield* runCommand('cat', [`/proc/${pid}/cgroup`]))
          .trim()
          .replace(/^0::/u, '')
          .replace(/\/[^/]+$/u, '')

        expect(
          (yield* runCommand('cat', [`/sys/fs/cgroup${stepSlice}/cpu.idle`])).trim(),
          'the slice holding the running Step is idle'
        ).toBe('1')

        expect(yield* applyRunnerPriority(testRunner, 'normal', { scoped: true })).toEqual({ priority: 'normal' })
        expect(yield* cpuWeight).toBe('[not set]')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })
})

describe("A Runner's Docker containers", () => {
  const rootless = { cgroupDriver: 'systemd', cgroupVersion: '2', rootless: true, name: 'desk' }
  const uid = 1000

  const ownDaemon = {
    kind: 'daemon' as const,
    daemon: rootless,
    socket: '/run/user/1000/docker.sock',
    socketOwner: uid
  }

  const onLinux: RunnerContainerOptions = { scoped: true, platform: 'linux', uid, hostname: 'desk' }

  it('reads the daemon from docker info: its cgroup driver and version, and whether it runs rootless', () => {
    expect(
      dockerDaemonCgroups('systemd\t2\t["name=seccomp,profile=builtin","name=rootless","name=cgroupns"]\tdesk\n')
    ).toEqual(rootless)
    expect(dockerDaemonCgroups('cgroupfs\t1\t["name=seccomp,profile=builtin"]\tlab')).toEqual({
      cgroupDriver: 'cgroupfs',
      cgroupVersion: '1',
      rootless: false,
      name: 'lab'
    })
    expect(dockerDaemonCgroups('')).toBeUndefined()
  })

  it('reads where Docker is from its host: a Unix socket, or another scheme', () => {
    expect(dockerEndpointOf('unix:///run/user/1000/docker.sock')).toEqual({
      kind: 'unix',
      path: '/run/user/1000/docker.sock'
    })
    expect(dockerEndpointOf('ssh://builder@build-host')).toEqual({ kind: 'other', scheme: 'ssh' })
    expect(dockerEndpointOf('tcp://127.0.0.1:2375')).toEqual({ kind: 'other', scheme: 'tcp' })
  })

  it("join its slice under its own user's rootless Docker on its machine, with systemd's driver on cgroup v2", () => {
    expect(runnerContainerPlacement(runnerId, ownDaemon, onLinux)).toEqual({ kind: 'in_slice', cgroupParent: slice })
  })

  it('say why they stay outside its slice: a root daemon, another user, another driver, no user manager, another machine or off Linux', () => {
    const outside = (probe: DockerProbe, options: Partial<RunnerContainerOptions> = {}) =>
      runnerContainerPlacement(runnerId, probe, { ...onLinux, ...options })

    const reason = (text: string) => ({ kind: 'outside', reason: expect.stringContaining(text) })

    expect(outside({ ...ownDaemon, daemon: { ...rootless, rootless: false } })).toEqual({
      ...reason('system.slice/docker.service'),
      cgroupParent: runnerSystemSliceName(runnerId)
    })
    expect(outside({ ...ownDaemon, socketOwner: 1001 })).toEqual(reason('another user'))
    expect(outside(ownDaemon, { uid: undefined })).toEqual(reason('another user'))
    expect(outside({ ...ownDaemon, daemon: { ...rootless, cgroupDriver: 'cgroupfs' } })).toEqual(reason('cgroupfs'))
    expect(outside({ ...ownDaemon, daemon: { ...rootless, cgroupVersion: '1' } })).toEqual(reason('cgroup v1'))
    expect(outside({ kind: 'other', scheme: 'ssh' })).toEqual(reason('over ssh'))
    expect(outside({ kind: 'other', scheme: 'tcp' })).toEqual(reason('over tcp'))
    expect(outside(ownDaemon, { scoped: false })).toEqual(reason('no systemd user manager'))
    expect(outside(ownDaemon, { platform: 'darwin' })).toEqual(reason('darwin'))
    expect(outside({ ...ownDaemon, daemon: { ...rootless, name: 'build-host' } })).toEqual(reason('build-host'))
    expect(outside(ownDaemon, { hostname: undefined })).toEqual(reason('another machine'))
  })

  it("go in the Runner's slice of the system's systemd under a root daemon on its machine with systemd's driver on cgroup v2", () => {
    const parentUnder = (daemon: Partial<typeof rootless>, options: Partial<RunnerContainerOptions> = {}) => {
      const placement = runnerContainerPlacement(
        'runner-1',
        { ...ownDaemon, socketOwner: 0, daemon: { ...rootless, rootless: false, ...daemon } },
        { ...onLinux, ...options }
      )

      return placement.kind === 'outside' ? placement.cgroupParent : placement.kind
    }

    expect(parentUnder({})).toBe('system-kitman\\x2drunner\\x2drunner\\x2d1.slice')
    expect(parentUnder({}, { scoped: false })).toBe(parentUnder({}))
    expect(parentUnder({ name: 'build-host' })).toBeUndefined()
    expect(parentUnder({}, { hostname: undefined })).toBeUndefined()
    expect(parentUnder({ cgroupDriver: 'cgroupfs' })).toBeUndefined()
    expect(parentUnder({ cgroupVersion: '1' })).toBeUndefined()
  })

  it('cannot tell where they go while Docker does not answer, and have nothing to place without Docker', () => {
    expect(
      runnerContainerPlacement(
        runnerId,
        { kind: 'unanswered', error: 'timed out', socket: '/run/docker.sock' },
        onLinux
      )
    ).toEqual({
      kind: 'unknown',
      reason: expect.stringContaining('timed out')
    })
    expect(runnerContainerPlacement(runnerId, { kind: 'none' }, onLinux)).toEqual({ kind: 'none' })
  })

  it("names what Docker leaves outside even in its slice: BuildKit's builds and containers made before or elsewhere", () => {
    expect(containersOutsideSlice({ kind: 'in_slice', cgroupParent: slice }).map(entry => entry.containers)).toEqual([
      expect.stringContaining('BuildKit'),
      expect.stringContaining('buildx builder'),
      expect.stringContaining('starts again')
    ])
    expect(containersOutsideSlice({ kind: 'outside', reason: 'its daemon runs as root' })).toEqual([
      { containers: 'The Docker containers its Steps and checks start', reason: 'its daemon runs as root' }
    ])
    expect(containersOutsideSlice({ kind: 'none' })).toEqual([])
  })

  it.effect(
    'asks Docker again before a container starts while it last did not answer, and keeps what started unplaced',
    () =>
      Effect.gen(function* () {
        const answers: DockerProbe[] = [
          { kind: 'unanswered', error: 'restarting', socket: ownDaemon.socket },
          { kind: 'unanswered', error: 'restarting', socket: ownDaemon.socket },
          ownDaemon
        ]

        let asked = 0
        const probe = Effect.sync(() => answers[Math.min(asked++, answers.length - 1)] ?? ownDaemon)
        const containers = yield* makeRunnerContainers(runnerId, probe, onLinux)

        expect(containers.outsideSlice()).toEqual([
          expect.objectContaining({ reason: expect.stringContaining('restarting') })
        ])

        // Still no answer: the container starts with no parent, and the report keeps it.
        expect(yield* containers.cgroupParent).toBeUndefined()
        expect(containers.outsideSlice()).toContainEqual(
          expect.objectContaining({
            containers: 'The containers it may have started while Docker did not answer it',
            uncertain: true
          })
        )

        // Docker is back: the next one joins the slice, and Docker is not asked again while it answers.
        expect(yield* containers.cgroupParent).toBe(slice)
        expect(yield* containers.cgroupParent).toBe(slice)
        expect(asked).toBe(3)
        expect(containers.outsideSlice().map(entry => entry.containers)).toEqual([
          expect.stringContaining('BuildKit'),
          expect.stringContaining('buildx builder'),
          expect.stringContaining('starts again'),
          'The containers it may have started while Docker did not answer it'
        ])
      })
  )

  it.effect('moves its containers to its system slice, and says so once, once a refresh finds a root daemon', () =>
    Effect.gen(function* () {
      let found: DockerProbe = ownDaemon

      const containers = yield* makeRunnerContainers(
        runnerId,
        Effect.sync(() => found),
        onLinux
      )

      expect(yield* containers.cgroupParent).toBe(slice)
      found = { ...ownDaemon, daemon: { ...rootless, rootless: false } }
      yield* containers.refresh

      expect(yield* containers.cgroupParent).toBe(runnerSystemSliceName(runnerId))
      yield* containers.noteOutside({ containers: 'Those of a Step without its proxy', reason: 'its proxy failed' })
      expect(containers.outsideSlice()).toEqual([
        { containers: 'The Docker containers its Steps and checks start', reason: expect.stringContaining('root') }
      ])
    })
  )

  it.effect(
    'sends what it starts to the daemon a refresh found, so a switched Docker context is where it is placed',
    () =>
      Effect.gen(function* () {
        let found: DockerProbe = { ...ownDaemon, socket: '/run/docker.sock', daemon: { ...rootless, rootless: false } }

        const containers = yield* makeRunnerContainers(
          runnerId,
          Effect.sync(() => found),
          onLinux
        )

        expect(yield* containers.target).toEqual({
          socket: '/run/docker.sock',
          cgroupParent: runnerSystemSliceName(runnerId)
        })
        found = ownDaemon
        yield* containers.refresh

        expect(yield* containers.target).toEqual({ socket: ownDaemon.socket, cgroupParent: slice })
        found = { kind: 'other', scheme: 'ssh' }
        yield* containers.refresh

        expect(yield* containers.target).toEqual({ socket: undefined, cgroupParent: undefined })
      })
  )
})

describe('The Docker socket that makes a user root', () => {
  it.live('is one this user may write to, and none it may not or that is missing', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const socket = `${directory}/docker.sock`
      const missing = `${directory}/missing.sock`
      const noConfiguredDocker = ConfigProvider.fromEnvRecord({ HOME: directory, DOCKER_HOST: `unix://${missing}` })

      const reached = (usual: readonly string[], platform: NodeJS.Platform = 'linux') =>
        reachedRootDockerSocket(usual, platform).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, noConfiguredDocker)
        )

      yield* fs.writeFileString(socket, '')

      expect(yield* reached([missing, socket])).toBe(socket)
      expect(yield* reached([missing])).toBeUndefined()

      if (process.getuid?.() === 0) return

      expect(yield* reached([socket], 'darwin')).toBeUndefined()
      yield* fs.chmod(socket, 0o400)
      expect(yield* reached([socket])).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

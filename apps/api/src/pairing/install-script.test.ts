import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import type * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { runnerReleaseManifest } from '../routes/runner-release'
import { installScript } from './install-script'

const releaseUrl = 'https://api.kitman.test/v1/runner-release'

/** The binary served for a platform: a fake `kitman` that logs how it was run, relative to `$HOME`. */
const servedKitman = (platform: string) =>
  `#!/bin/sh\n# ${platform}\necho "kitman \${0#$HOME/} $*" >> "$KITMAN_CALLS"\n`

/**
 * A machine with only the named commands, each a fake that logs its call; `curl` serves fake installers and the
 * control plane's Runner release.
 */
const machine = (
  options: {
    readonly system?: string
    readonly cpu?: string
    readonly has?: readonly string[]
    readonly lingerRefused?: boolean
    readonly wrongChecksum?: boolean
  } = {}
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-install-' })
    const bin = path.join(root, 'bin')
    const home = path.join(root, 'home')
    const templates = path.join(root, 'templates')
    const served = path.join(root, 'served')
    const bunBin = path.join(home, '.bun', 'bin')
    const log = path.join(root, 'calls.log')
    const system = options.system ?? 'Linux'

    yield* fs.makeDirectory(bin)
    yield* fs.makeDirectory(home)
    yield* fs.makeDirectory(served)

    const fake = (directory: string, name: string, body = '') =>
      Effect.gen(function* () {
        yield* fs.makeDirectory(directory, { recursive: true })
        yield* fs.writeFileString(path.join(directory, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n${body}\n`)
        yield* fs.chmod(path.join(directory, name), 0o755)
      })

    const installer = (directory: string, name: string) =>
      `mkdir -p "${directory}" && cp "${path.join(templates, name)}" "${directory}/${name}"`

    yield* fake(templates, 'herdr')
    yield* fake(templates, 'herdr-core')
    yield* fake(templates, 'bun')

    const sums: string[] = []

    for (const platform of ['linux/amd64', 'linux/arm64', 'darwin/amd64', 'darwin/arm64']) {
      const name = `kitman-${platform.replace('/', '-')}`
      const bytes = servedKitman(platform)
      const digest = digestSha256(options.wrongChecksum ? `${bytes}tampered` : bytes, 'hex')

      yield* fs.writeFileString(path.join(served, name), bytes)
      sums.push(`${digest}  ${name}\n`)
    }

    yield* fs.writeFileString(
      path.join(served, 'manifest.json'),
      encodeJsonStringSync(runnerReleaseManifest('https://api.kitman.test', '1.2.3', sums.join('')))
    )

    for (const tool of ['sh', 'mkdir', 'cp', 'cat', 'tr', 'sed', 'rm', 'mv', 'chmod', 'ln'])
      yield* fs.symlink(`/bin/${tool}`, path.join(bin, tool))
    yield* fake(bin, 'uname', `[ "$1" = -s ] && echo ${system} || echo ${options.cpu ?? 'x86_64'}`)
    yield* fake(
      bin,
      'curl',
      [
        'case "$2" in',
        `  https://bun.sh/install) echo '${installer(bunBin, 'bun')}' ;;`,
        `  https://herdr.dev/install.sh) echo '${installer(path.join(home, '.local', 'bin'), 'herdr')}' ;;`,
        `  https://releases.herdr.dev/core/install.sh) echo '${installer(path.join(home, '.local', 'bin'), 'herdr-core')}' ;;`,
        `  ${releaseUrl}) cat "${served}/manifest.json" ;;`,
        `  -o) cp "${served}/kitman-$(echo "\${4#${releaseUrl}/}" | tr / -)" "$3" ;;`,
        'esac'
      ].join('\n')
    )
    // Logs once curl has piped the whole script, so the pair logs in pipeline order.
    yield* fs.writeFileString(
      path.join(bin, 'bash'),
      `#!/bin/sh\nscript=$(cat)\necho "bash $*" >> "${log}"\nsh -c "$script"\n`
    )
    yield* fs.chmod(path.join(bin, 'bash'), 0o755)
    yield* fake(bin, 'unzip')

    if (system === 'Linux') {
      yield* fake(bin, 'sha256sum', 'exec /bin/sha256sum "$@"')
      yield* fake(bin, 'loginctl', options.lingerRefused ? 'exit 1' : '')
    } else yield* fake(bin, 'shasum', '[ "$1 $2" = "-a 256" ] && exec /bin/sha256sum "$3"')

    for (const name of options.has ?? []) yield* fake(bin, name)

    const run = (...args: readonly string[]) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(log, '')

        const handle = yield* spawner.spawn(
          ChildProcess.make('/bin/sh', ['-c', installScript('https://api.kitman.test'), 'sh', ...args], {
            stdin: 'ignore',
            extendEnv: false,
            env: { PATH: bin, HOME: home, KITMAN_CALLS: log }
          })
        )

        const [stderr, status] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
          {
            concurrency: 2
          }
        )

        const calls = (yield* fs.readFileString(log)).replaceAll(home, '~').trim().split('\n').filter(Boolean)

        return { status, stderr, calls }
      }).pipe(Effect.scoped)

    const dataDirectory =
      system === 'Darwin' ? path.join(home, 'Library', 'Application Support') : path.join(home, '.local', 'share')

    const installed = Effect.gen(function* () {
      const versions = path.join(dataDirectory, 'kitman', 'versions')
      const binary = path.join(versions, '1.2.3', 'kitman')
      const link = path.join(home, '.local', 'bin', 'kitman')

      return {
        versions: (yield* fs.exists(versions)) ? yield* fs.readDirectory(versions) : [],
        binary: (yield* fs.exists(binary)) ? yield* fs.readFileString(binary) : undefined,
        link: (yield* fs.exists(link)) ? yield* fs.readLink(link) : undefined,
        linkTarget: binary
      }
    })

    return {
      run,
      installed,
      herdrInstalled: fs.exists(path.join(home, '.local', 'bin', 'herdr')),
      herdrCoreInstalled: fs.exists(path.join(home, '.local', 'bin', 'herdr-core'))
    }
  })

const onMachine = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>
) => effect.pipe(Effect.scoped, Effect.provide(BunServices.layer))

describe('install script', () => {
  it.live('installs Bun, herdr-core and the verified kitman on a bare Linux machine, then pairs through it', () =>
    onMachine(
      Effect.gen(function* () {
        const { run, installed, herdrInstalled, herdrCoreInstalled } = yield* machine()

        const result = yield* run('kp_code')

        expect(result.status).toBe(0)
        expect(result.calls).toEqual([
          'uname -s',
          'uname -m',
          'curl -fsSL https://bun.sh/install',
          'bash ',
          'curl -fsSL https://releases.herdr.dev/core/install.sh',
          `curl -fsSL ${releaseUrl}`,
          `curl -fsSL -o ~/.local/share/kitman/versions/.kitman-1.2.3.download ${releaseUrl}/linux/amd64`,
          'sha256sum ~/.local/share/kitman/versions/.kitman-1.2.3.download',
          'loginctl enable-linger',
          'kitman .local/bin/kitman pair kp_code --api-url https://api.kitman.test'
        ])

        const { binary, link, linkTarget, versions } = yield* installed

        expect(versions).toEqual(['1.2.3'])
        expect(binary).toBe(servedKitman('linux/amd64'))
        expect(link).toBe(linkTarget)
        expect(yield* herdrCoreInstalled).toBe(true)
        expect(yield* herdrInstalled).toBe(false)
      })
    )
  )

  it.live.each([
    ['arm64', 'darwin/arm64'],
    ['x86_64', 'darwin/amd64']
  ] as const)(
    'installs the verified kitman on a %s Mac under Application Support, then pairs through it',
    ([cpu, platform]) =>
      onMachine(
        Effect.gen(function* () {
          const { run, installed, herdrInstalled, herdrCoreInstalled } = yield* machine({
            system: 'Darwin',
            cpu,
            has: ['bun', 'herdr-core']
          })

          const result = yield* run('kp_code')
          const download = '~/Library/Application Support/kitman/versions/.kitman-1.2.3.download'

          expect(result.status).toBe(0)
          expect(result.calls).toEqual([
            'uname -s',
            'uname -m',
            `curl -fsSL ${releaseUrl}`,
            `curl -fsSL -o ${download} ${releaseUrl}/${platform}`,
            `shasum -a 256 ${download}`,
            'kitman .local/bin/kitman pair kp_code --api-url https://api.kitman.test'
          ])

          const { binary, link, linkTarget } = yield* installed

          expect(binary).toBe(servedKitman(platform))
          expect(link).toBe(linkTarget)
          expect(yield* herdrCoreInstalled).toBe(false)
          expect(yield* herdrInstalled).toBe(false)
        })
      )
  )

  it.live('installs nothing when the checksum is wrong', () =>
    onMachine(
      Effect.gen(function* () {
        const { run, installed } = yield* machine({ has: ['bun', 'herdr'], wrongChecksum: true })

        const result = yield* run('kp_code')

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('kitman 1.2.3 for linux/amd64 does not match its sha256; nothing was installed')
        expect(result.calls.some(call => call.includes('pair'))).toBe(false)
        expect(yield* installed).toMatchObject({ versions: [], binary: undefined, link: undefined })
      })
    )
  )

  it.live('downloads nothing when the version is installed, so running it again only pairs', () =>
    onMachine(
      Effect.gen(function* () {
        const { run } = yield* machine()

        expect((yield* run('kp_code')).status).toBe(0)
        expect((yield* run('kp_other')).calls).toEqual([
          'uname -s',
          'uname -m',
          `curl -fsSL ${releaseUrl}`,
          'loginctl enable-linger',
          'kitman .local/bin/kitman pair kp_other --api-url https://api.kitman.test'
        ])
      })
    )
  )

  it.live('passes what follows the code on to kitman pair, such as a credential file for a container', () =>
    onMachine(
      Effect.gen(function* () {
        const result = yield* (yield* machine({ has: ['bun', 'herdr'] })).run(
          'kp_code',
          '--credential-file',
          '/srv/kitman/runner.json'
        )

        expect(result.status).toBe(0)
        expect(result.calls.at(-1)).toBe(
          'kitman .local/bin/kitman pair kp_code --credential-file /srv/kitman/runner.json --api-url https://api.kitman.test'
        )
      })
    )
  )

  it.live.each([
    ['x86_64', 'linux/amd64', ['kp_code', '--vm']],
    ['aarch64', 'linux/arm64', ['--vm', 'kp_code']]
  ] as const)('installs kitman alone on a bare %s machine that joins with --vm', ([cpu, platform, args]) =>
    onMachine(
      Effect.gen(function* () {
        const { run, installed, herdrCoreInstalled } = yield* machine({ cpu })

        const result = yield* run(...args)

        expect(result.status).toBe(0)
        expect(result.calls).toEqual([
          'uname -s',
          'uname -m',
          `curl -fsSL ${releaseUrl}`,
          `curl -fsSL -o ~/.local/share/kitman/versions/.kitman-1.2.3.download ${releaseUrl}/${platform}`,
          'sha256sum ~/.local/share/kitman/versions/.kitman-1.2.3.download',
          `kitman .local/bin/kitman pair ${args.join(' ')} --api-url https://api.kitman.test`
        ])
        expect((yield* installed).binary).toBe(servedKitman(platform))
        expect(yield* herdrCoreInstalled).toBe(false)
      })
    )
  )

  it.live('prints the command that enables lingering when it is refused, and still pairs', () =>
    onMachine(
      Effect.gen(function* () {
        const result = yield* (yield* machine({ has: ['bun', 'herdr'], lingerRefused: true })).run('kp_code')

        expect(result.status).toBe(0)
        expect(result.stderr).toContain('sudo loginctl enable-linger $USER')
        expect(result.calls.at(-1)).toBe('kitman .local/bin/kitman pair kp_code --api-url https://api.kitman.test')
      })
    )
  )

  it.live('says so and changes nothing on a platform it does not support', () =>
    onMachine(
      Effect.gen(function* () {
        const result = yield* (yield* machine({ system: 'FreeBSD' })).run('kp_code')

        expect(result.status).toBe(1)
        expect(result.stderr).toBe('kitman: pairing a machine needs Linux or macOS; this one runs FreeBSD\n')
        expect(result.calls).toEqual(['uname -s'])
      })
    )
  )

  it.live('says how to run it when the Pairing Code is missing', () =>
    onMachine(
      Effect.gen(function* () {
        const result = yield* (yield* machine()).run()

        expect(result.status).toBe(1)
        expect(result.stderr).toContain('sh -s -- <pairing code>')
        expect(result.calls).toEqual([])
      })
    )
  )
})

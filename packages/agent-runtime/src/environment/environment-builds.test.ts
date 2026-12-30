import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { buildxPlugin } from './environment-builds'

const reference = 'secret://team/API_TOKEN'

const offered = 'id=kitman_ca,src=/etc/kitman/trust.pem'

/** Prints what it was given; with --print, the definition in $PRINTED instead. With $OLD, it knows no `+=`, as before 0.22.0. */
const imageBuildx = `#!/bin/sh
for word do
  case $OLD$word in 'yes*.secrets+='*) echo 'ERROR: unknown key: secrets+' >&2; exit 1 ;; esac
done
for word do
  if [ "$word" = --print ]; then
    [ -z "$UNREADABLE" ] || { echo 'ERROR: no such target' >&2; exit 4; }
    printf '%s\n' "$PRINTED"
    exit
  fi
done
echo "$@"
if [ -n "$READS" ]; then cat; fi
[ -z "$HANGS" ] || { trap 'echo ended; exit 0' TERM; kill -TERM "$PPID"; while :; do sleep 0.02; done; }
exit "\${EXIT:-0}"`

const definition = (args: string) => `{
  "group": {
    "default": {
      "targets": [
        "app"
      ]
    }
  },
  "target": {
    "app": {
      "context": ".",
      "contexts": {
        "docs": "secret://team/IN_A_CONTEXT"
      },
      "args": {
        ${args}
      },
      "secret": [
        {
          "id": "token",
          "env": "API_TOKEN"
        }
      ]
    }
  }
}`

/** Runs the plugin before a stand-in for the image's buildx; `isSlow` when it takes a while to learn which its build is. */
const plugin = (
  args: readonly string[],
  {
    env = {},
    stdin = '',
    isSlow = false
  }: { readonly env?: Record<string, string>; readonly stdin?: string; readonly isSlow?: boolean } = {}
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-buildx-' })
    yield* fs.writeFileString(`${directory}/image-buildx`, imageBuildx, { mode: 0o755 })
    const script = buildxPlugin(`${directory}/image-buildx`)
    const slowed = script.replace('\nbuild=$!', '\nsleep 0.3; build=$!')
    expect(slowed).not.toBe(script)
    yield* fs.writeFileString(`${directory}/docker-buildx`, isSlow ? slowed : script, { mode: 0o755 })

    const { stdout, stderr, exitCode } = yield* spawner.spawn(
      ChildProcess.make(`${directory}/docker-buildx`, args, {
        extendEnv: true,
        env: { PRINTED: definition('"TARGET": "one"'), ...env },
        stdin: Stream.make(new TextEncoder().encode(stdin))
      })
    )

    const [said, complained, code] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(stdout)), Stream.mkString(Stream.decodeText(stderr)), exitCode],
      { concurrency: 'unbounded' }
    )

    return { said, complained, code: Number(code) }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

describe("an Environment's docker-buildx", () => {
  it.live.each([
    { given: ['buildx', 'build', '-t', 'app', '.'], runs: `buildx build --secret ${offered} -t app .` },
    { given: ['--context', 'build', 'buildx', 'b', '.'], runs: `--context build buildx b --secret ${offered} .` },
    { given: ['buildx', 'build', '--', '.'], runs: `buildx build --secret ${offered} -- .` },
    { given: ['buildx', 'bake', 'app'], runs: `buildx bake --set *.secrets+=${offered} app` },
    { given: ['--builder=other', 'f', '--', 'app'], runs: `--builder=other f --set *.secrets+=${offered} -- app` },
    {
      given: ['buildx', 'debug', '--on', 'error', 'build', '.'],
      runs: `buildx debug --on error build --secret ${offered} .`
    },
    { given: ['buildx', 'dap', 'build', '.'], runs: `buildx dap build --secret ${offered} .` },
    { given: ['buildx', 'ls', 'build'], runs: 'buildx ls build' },
    { given: ['docker-cli-plugin-metadata'], runs: 'docker-cli-plugin-metadata' }
  ])('has the image\'s own run "$runs"', ({ given, runs }) =>
    Effect.gen(function* () {
      expect(yield* plugin(given)).toEqual({ said: `${runs}\n`, complained: '', code: 0 })
    })
  )

  it.live.each([
    { from: 'the command line', given: ['build', '--build-arg', `TOKEN=${reference}`, '.'], env: {} },
    { from: 'the command line, in one word', given: ['build', `--build-arg=TOKEN=x ${reference}`, '.'], env: {} },
    { from: 'the command line of a debugger', given: ['debug', 'build', '--build-arg', `TOKEN=${reference}`], env: {} },
    { from: 'a variable', given: ['build', '--build-arg', 'TOKEN', '.'], env: { TOKEN: `Bearer ${reference}` } },
    {
      from: 'a bake or Compose file',
      given: ['bake', '-f', '-'],
      env: { PRINTED: definition(`"A": "one",\n        "TOKEN": "a \\"${reference}\\"",\n        "Z": null`) }
    },
    {
      from: 'a bake file, with a buildx from before 0.22.0',
      given: ['bake'],
      env: { OLD: 'yes', PRINTED: definition(`"TOKEN": "${reference}"`) }
    }
  ])('refuses a build argument with a reference from $from by name', ({ given, env }) =>
    Effect.gen(function* () {
      const { said, complained, code } = yield* plugin(given, { env })

      expect({ said, code }).toEqual({ said: '', code: 1 })
      expect(complained).toContain(`The build argument TOKEN holds the reference ${reference}`)
      expect(complained).not.toContain('IN_A_CONTEXT')
    })
  )

  it.live('hands on a build without a reference in its arguments, with the secret that holds one', () =>
    Effect.gen(function* () {
      const given = [
        'build',
        '--secret',
        'id=token,env=TOKEN',
        '--build-arg',
        'NAME=secret',
        '--build-arg',
        'UNSET',
        '.'
      ]

      expect(yield* plugin(given, { env: { TOKEN: reference } })).toMatchObject({ complained: '', code: 0 })
    })
  )

  it.live.each([{ given: ['-f', '-'] }, { given: ['--file=-'] }, { given: ['-f-'] }])(
    'hands on a definition from its input with $given',
    ({ given }) =>
      Effect.gen(function* () {
        const { said } = yield* plugin(['bake', ...given], { stdin: '{\n  "target": {}\n}\n', env: { READS: 'yes' } })

        expect(said).toBe(`bake --set *.secrets+=${offered} ${given.join(' ')}\n{\n  "target": {}\n}\n`)
      })
  )

  it.live('hands on the input of a build', () =>
    Effect.gen(function* () {
      const { said } = yield* plugin(['build', '-'], { stdin: 'FROM scratch\n', env: { READS: 'yes' } })

      expect(said).toBe(`build --secret ${offered} -\nFROM scratch\n`)
    })
  )

  it.live("fails as the image's own does where that cannot read what to bake", () =>
    Effect.gen(function* () {
      expect(yield* plugin(['bake'], { env: { UNREADABLE: 'yes' } })).toEqual({
        said: '',
        complained: 'ERROR: no such target\n',
        code: 4
      })
    })
  )

  it.live.each([{ exits: '0' }, { exits: '3' }])(
    'leaves a bake alone and says so where the buildx is from before 0.22.0, which exits with $exits',
    ({ exits }) =>
      Effect.gen(function* () {
        const { said, complained, code } = yield* plugin(['buildx', 'bake', '-f', '-', 'app'], {
          stdin: '{}\n',
          env: { OLD: 'yes', READS: 'yes', EXIT: exits }
        })

        expect({ said, code }).toEqual({ said: 'buildx bake -f - app\n{}\n', code: Number(exits) })
        expect(complained).toMatch(/^Kitman: .* kitman_ca, which takes buildx 0\.22\.0 or later\..*\n$/u)
      })
  )

  it.live.each([{ list: ['--list=targets'] }, { list: ['--list', 'variables'] }, { list: ['--list-targets'] }])(
    "has the image's own list what a bake from its input has with $list",
    ({ list }) =>
      Effect.gen(function* () {
        const given = ['bake', '-f', '-', ...list]

        expect(yield* plugin(given, { stdin: '{}\n', env: { UNREADABLE: 'yes', READS: 'yes' } })).toEqual({
          said: `${given.join(' ')}\n{}\n`,
          complained: '',
          code: 0
        })
      })
  )

  it.live('says which line to add to a step once a build fails, and keeps how it ended', () =>
    Effect.gen(function* () {
      const { complained, code } = yield* plugin(['build', '.'], { env: { EXIT: '3' } })

      expect(code).toBe(3)
      expect(complained).toContain(
        'RUN --mount=type=secret,id=kitman_ca,target=/etc/ssl/certs/ca-certificates.crt,mode=0444 '
      )
      expect(yield* plugin(['ls'], { env: { EXIT: '3' } })).toMatchObject({ complained: '', code: 3 })
    })
  )

  it.live.each([
    { when: 'told to end', isSlow: false },
    { when: 'told to end before it knows which it is', isSlow: true }
  ])('ends the build when it is $when', ({ isSlow }) =>
    Effect.gen(function* () {
      const { said, complained } = yield* plugin(['build', '.'], { env: { HANGS: 'yes' }, isSlow })

      expect(said).toContain('ended\n')
      expect(complained).toBe('')
    })
  )
})

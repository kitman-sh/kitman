import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as Option from 'effect/Option'
import type * as Scope from 'effect/Scope'
import type { StartCheckPostgres } from './check-postgres'
import { CheckPostgresUnavailable } from './check-postgres-container'
import { readLocalSurface } from './repository-profile'
import { bringUpSurface, captureSurface, whileUp } from './surface'
import { groupAlive, moduleSurface, surfaceRepository } from './surface.test-support'

const tempDirectory = Effect.flatMap(FileSystem.FileSystem, fs => fs.makeTempDirectoryScoped({ prefix: 'surface-' }))

const read = (file: string) => Effect.flatMap(FileSystem.FileSystem, fs => fs.readFileString(file))

const exists = (file: string) => Effect.flatMap(FileSystem.FileSystem, fs => fs.exists(file))

/** The Surface `web` of a repository with this profile and these files. */
const declared = (profile: string, files?: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const checkout = yield* surfaceRepository(yield* tempDirectory, profile, files)
    const { surface } = yield* readLocalSurface(checkout, '', 'web')

    return { checkout, surface: Option.getOrThrow(surface), secrets: {} }
  })

/** A server that goes on accepting connections for a while after SIGTERM. */
const slowToStop = `process.on('SIGTERM', () => setTimeout(() => process.exit(), 700))
Bun.serve({ port: Number(process.env.PORT), fetch: () => new Response('ok') })
console.log('serving')`

const serving = 'exec bun -e "Bun.serve({ port: Number(process.env.PORT), fetch: () => new Response() })"'

/** A Surface whose `up` is a command, with `more` of its keys. */
const commandSurface = (more = '') =>
  `{ surfaces: { web: { up: { command: '${serving}' }, ports: ['PORT'], address: 'http://localhost:$PORT', paths: ['src/**'], ${more} } } }`

const live = <A, E>(
  body: Effect.Effect<A, E, BunServices.BunServices | Scope.Scope>,
  env: Readonly<Record<string, string>> = {}
) =>
  body.pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord(env)),
    Effect.scoped,
    Effect.provide(BunServices.layer)
  )

const failure = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flip(Effect.scoped(effect))

describe('bringing a Surface up', () => {
  it.live('runs up, ready and prepare in turn, then leaves no process and no state', () =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(moduleSurface.profile, moduleSurface.files)

        const { group, stateDir } = yield* Effect.scoped(
          Effect.gen(function* () {
            const running = yield* bringUpSurface(web)
            const { address, stateDir, ports } = running

            expect(address).toBe(`http://localhost:${ports.PORT}/`)
            expect(running.variables).toEqual({
              PORT: String(ports.PORT),
              KITMAN_SURFACE_ADDRESS: address,
              KITMAN_SURFACE_STATE: stateDir
            })
            expect(yield* read(`${stateDir}/hooks`)).toBe('ready prepare ')
            expect(decodeJsonStringSync(yield* read(`${stateDir}/input.json`))).toEqual({ address, stateDir })

            const group = Number(yield* read(`${web.checkout}/group`))

            expect(groupAlive(group)).toBe(true)

            return { group, stateDir }
          })
        )

        expect(groupAlive(group)).toBe(false)
        expect(yield* exists(stateDir)).toBe(false)
      })
    )
  )

  it.live('fails with what a defineUp module throws', () =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(moduleSurface.profile, {
          ...moduleSurface.files,
          'surface/up.ts': `import { defineUp } from '@kitman-sh/sdk/surface'
export default defineUp(async () => { throw new Error('the database is not migrated') })`
        })

        const error = yield* failure(bringUpSurface(web))

        expect(error._tag).toBe('SurfaceUpFailed')
        expect(error.message).toContain('up threw: the database is not migrated')
      })
    )
  )

  it.live('fails with what a defineUp module throws, though a server it started still accepts connections', () =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(moduleSurface.profile.replace("ready: { module: './surface/ready.ts' },", ''), {
          ...moduleSurface.files,
          'server.ts': slowToStop,
          'surface/up.ts': `import { defineUp } from '@kitman-sh/sdk/surface'
export default defineUp(async ({ ports }) => {
  Bun.spawn([process.execPath, 'server.ts'], { stdio: ['ignore', 'inherit', 'inherit'] })
  while (!(await fetch('http://localhost:' + ports.PORT).then(() => true, () => false))) await Bun.sleep(20)
  throw new Error('the database is not migrated')
})`
        })

        const error = yield* failure(bringUpSurface(web))

        expect(error._tag).toBe('SurfaceUpFailed')
        expect(error.message).toContain('up threw: the database is not migrated')
        expect(error.message).toContain('serving')
      })
    )
  )

  it.live('fails when a command up exits, though a server it left behind still accepts connections', () =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(commandSurface("ready: { command: 'sh ready.sh' }").replace(serving, 'sh up.sh'), {
          'server.ts': slowToStop,
          'up.sh': 'bun server.ts & sleep 1; touch exiting; exit 3',
          'ready.sh': `if [ -e exiting ]; then sleep 0.2; echo '{"ready":true}'
else echo '{"ready":false,"reason":"starting"}'; fi`
        })

        const error = yield* failure(bringUpSurface(web))

        expect(error._tag).toBe('SurfaceUpFailed')
        expect(error.message).toContain('up exited with code 3 before it was ready')
      })
    )
  )

  it.live('ignores what a defineUp module returns, and does not make what it starts act as Bun', () =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(moduleSurface.profile, {
          ...moduleSurface.files,
          'surface/up.ts': `import { defineUp } from '@kitman-sh/sdk/surface'
import { writeFileSync } from 'node:fs'
export default defineUp(({ ports }) => {
  writeFileSync('be-bun', String(process.env.BUN_BE_BUN))
  const started = { server: Bun.serve({ port: ports.PORT, fetch: () => new Response('ok') }) }
  started.self = started
  return started
})`
        })

        const { address } = yield* bringUpSurface(web)

        expect((yield* HttpClient.get(address).pipe(Effect.provide(FetchHttpClient.layer))).status).toBe(200)
        expect(yield* read(`${web.checkout}/be-bun`)).toBe('undefined')
      })
    )
  )

  it.live('fails naming the hook when a module returns what JSON cannot hold', () =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(moduleSurface.profile, {
          ...moduleSurface.files,
          'surface/ready.ts': `import { defineReady } from '@kitman-sh/sdk/surface'
export default defineReady(() => ({ ready: true, count: 1n }))`
        })

        const error = yield* failure(bringUpSurface(web))

        expect(error._tag).toBe('SurfaceHookOutputInvalid')
        expect(error.message).toContain('surfaces.web.ready')
        expect(error.message).toContain('JSON')
      })
    )
  )

  it.live('fails with the last output of a module that exits before it is ready', () =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(moduleSurface.profile, {
          ...moduleSurface.files,
          'surface/up.ts': `import { defineUp } from '@kitman-sh/sdk/surface'
export default defineUp(() => { console.log('port is taken'); setTimeout(() => process.exit(4), 50) })`
        })

        const error = yield* failure(bringUpSurface(web))

        expect(error._tag).toBe('SurfaceUpFailed')
        expect(error.message).toContain('up exited with code 4')
        expect(error.message).toContain('port is taken')
      })
    )
  )

  it.live('waits for a module to return before it asks whether the Surface is ready', () =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(moduleSurface.profile, {
          ...moduleSurface.files,
          'surface/up.ts': `import { defineUp } from '@kitman-sh/sdk/surface'
export default defineUp(async ({ ports }) => {
  Bun.serve({ port: ports.PORT, fetch: () => new Response('ok') })
  await new Promise(() => setInterval(() => {}, 1000))
})`
        })

        const error = yield* failure(bringUpSurface(web))

        expect(error._tag).toBe('SurfaceNotReady')
        expect(error.message).toContain('up has not returned')
      }),
      { KITMAN_SURFACE_READY_TIMEOUT_MS: '1500' }
    )
  )

  it.live('takes a command without a ready hook as ready once its port accepts connections', () =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(commandSurface())
        const { address } = yield* bringUpSurface(web)

        expect((yield* HttpClient.get(address).pipe(Effect.provide(FetchHttpClient.layer))).status).toBe(200)
      })
    )
  )

  it.live('gives two Surfaces brought up at once a free port each', () =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(commandSurface())
        const both = yield* Effect.all([bringUpSurface(web), bringUpSurface(web)], { concurrency: 2 })
        const [first, second] = both.map(running => running.ports['PORT'])

        expect(first).toBeGreaterThan(0)
        expect(second).toBeGreaterThan(0)
        expect(first).not.toBe(second)
      })
    )
  )

  it.live('fails naming the setting when the ready hook never says ready, and stops what it started', () =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(moduleSurface.profile, {
          ...moduleSurface.files,
          'surface/ready.ts': `import { defineReady } from '@kitman-sh/sdk/surface'
export default defineReady(() => new Promise(() => setInterval(() => {}, 1000)))`
        })

        const error = yield* failure(bringUpSurface(web))

        expect(error._tag).toBe('SurfaceNotReady')
        expect(error.message).toContain('KITMAN_SURFACE_READY_TIMEOUT_MS')
        expect(groupAlive(Number(yield* read(`${web.checkout}/group`)))).toBe(false)
      }),
      { KITMAN_SURFACE_READY_TIMEOUT_MS: '1500' }
    )
  )

  it.live('says why the ready hook last said no', () =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(commandSurface("ready: { command: 'cat ready.json' }"), {
          'ready.json': '{"ready":false,"reason":"still seeding"}'
        })

        expect((yield* failure(bringUpSurface(web))).message).toContain('still seeding')
      }),
      { KITMAN_SURFACE_READY_TIMEOUT_MS: '1500' }
    )
  )

  it.live('refuses a timeout that is no number of milliseconds', () =>
    live(
      Effect.gen(function* () {
        const error = yield* failure(bringUpSurface(yield* declared(commandSurface())))

        expect(error._tag).toBe('SurfaceSettingInvalid')
        expect(error.message).toContain('KITMAN_SURFACE_READY_TIMEOUT_MS')
      }),
      { KITMAN_SURFACE_READY_TIMEOUT_MS: 'soon' }
    )
  )

  it.live('fails listing each problem prepare reports, then leaves no process and no state', () =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(moduleSurface.profile, {
          ...moduleSurface.files,
          'surface/prepare.sh': `printf %s "$KITMAN_SURFACE_STATE" > state
echo '{"problems":[{"message":"the QA login was refused"},{"message":"no Team was seeded"}]}'`
        })

        const error = yield* failure(bringUpSurface(web))

        expect(error._tag).toBe('SurfacePrepareFailed')
        expect(error.message).toContain('the QA login was refused')
        expect(error.message).toContain('no Team was seeded')
        expect(groupAlive(Number(yield* read(`${web.checkout}/group`)))).toBe(false)
        expect(yield* exists(yield* read(`${web.checkout}/state`))).toBe(false)
      })
    )
  )

  it.live('stops everything when it is interrupted while it comes up', () =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(moduleSurface.profile, {
          ...moduleSurface.files,
          'surface/prepare.sh': 'printf %s "$KITMAN_SURFACE_STATE" > state; sleep 300'
        })

        const interrupted = yield* Effect.exit(
          Effect.scoped(bringUpSurface(web)).pipe(
            Effect.raceFirst(
              Effect.gen(function* () {
                while (!(yield* exists(`${web.checkout}/state`))) yield* Effect.sleep('50 millis')

                return yield* Effect.fail('stop')
              })
            )
          )
        )

        expect(Exit.isFailure(interrupted)).toBe(true)
        expect(groupAlive(Number(yield* read(`${web.checkout}/group`)))).toBe(false)
        expect(yield* exists(yield* read(`${web.checkout}/state`))).toBe(false)
      })
    )
  )

  it.live.each([
    ['ready', '{"ready":"yes"}', 'ready'],
    ['ready', '{"ready":false}', 'reason'],
    ['prepare', '{"problems":[{"text":"no login"}]}', 'problems[0].message']
  ] as const)('fails naming the %s hook and the field when its output is malformed', ([hook, output, field]) =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(commandSurface(`${hook}: { command: 'cat answer.json' }`), {
          'answer.json': output
        })

        const error = yield* failure(bringUpSurface(web))

        expect(error._tag).toBe('SurfaceHookOutputInvalid')
        expect(error.message).toContain(`surfaces.web.${hook}`)
        expect(error.message).toContain(`${field}: `)
      })
    )
  )

  it.live('fails naming the hook when a command prints something other than JSON', () =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(commandSurface("prepare: { command: 'echo signed in' }"))
        const error = yield* failure(bringUpSurface(web))

        expect(error._tag).toBe('SurfaceHookOutputInvalid')
        expect(error.message).toContain('surfaces.web.prepare')
        expect(error.message).toContain('stdout: it is not one JSON value')
      })
    )
  )

  it.live.each([
    ['up', 'defineUp'],
    ['ready', 'defineReady'],
    ['prepare', 'definePrepare']
  ] as const)('refuses a %s module whose default export is not a %s', ([hook, define]) =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(
          moduleSurface.profile.replace(
            "prepare: { command: 'sh surface/prepare.sh' }",
            "prepare: { module: './surface/prepare.ts' }"
          ),
          {
            ...moduleSurface.files,
            'surface/prepare.ts': `import { definePrepare } from '@kitman-sh/sdk/surface'
export default definePrepare(() => ({ problems: [] }))`,
            [`surface/${hook}.ts`]: `import { defineCapture } from '@kitman-sh/sdk/surface'
export default defineCapture(() => ({ captures: [], problems: [] }))`
          }
        )

        const error = yield* failure(bringUpSurface(web))

        expect(error._tag).toBe('SurfaceHookMismatch')
        expect(error.message).toContain(define)
        expect(error.message).toContain(`./surface/${hook}.ts`)
      })
    )
  )

  it.live('fails at once when a ready module cannot be loaded', () =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(commandSurface("ready: { module: './gone.ts' }"))
        const error = yield* failure(bringUpSurface(web))

        expect(error._tag).toBe('SurfaceHookFailed')
        expect(error.message).toContain('./gone.ts')
      })
    )
  )

  it.live('gives its Secrets to prepare alone, and never shows their values', () =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(
          commandSurface(`prepare: { command: 'sh prepare.sh', secrets: ['QA_PASSWORD'] }`).replace(
            'exec bun',
            'env > up-env; exec bun'
          ),
          { 'prepare.sh': `echo '{"problems":[{"message":"'"$QA_PASSWORD"' was refused"}]}'` }
        )

        const missing = yield* failure(bringUpSurface(web))

        expect(missing._tag).toBe('SurfaceSecretMissing')
        expect(missing.message).toContain('QA_PASSWORD')

        const error = yield* failure(bringUpSurface({ ...web, secrets: { QA_PASSWORD: 'hunter2-value' } }))

        expect(error._tag).toBe('SurfacePrepareFailed')
        expect(error.message).toContain('was refused')
        expect(error.message).not.toContain('hunter2-value')
        expect(yield* read(`${web.checkout}/up-env`)).not.toContain('QA_PASSWORD')
      })
    )
  )

  it.live('starts the Postgres that names the Surface for it, and gives its URL to up and prepare', () =>
    live(
      Effect.gen(function* () {
        const profile = commandSurface("prepare: { command: 'sh prepare.sh' }")
          .replace(serving, 'sh up.sh')
          .replace(/ \}$/u, ", sandbox: { services: [{ kind: 'postgres', surfaces: ['web'] }] } }")

        const web = yield* declared(profile, {
          'up.sh': `printf %s "$POSTGRES_URL" > up-url; ${serving}`,
          'prepare.sh': `printf %s "$POSTGRES_URL" > prepare-url; echo '{"problems":[]}'`
        })

        const events: string[] = []

        const postgres: StartCheckPostgres = () =>
          Effect.acquireRelease(
            Effect.sync(() => {
              events.push('started')

              return { container: 'surface-pg', hostPort: 49_200, user: 'kitman', password: 'local' }
            }),
            () => Effect.sync(() => events.push('stopped'))
          )

        const refused = yield* failure(bringUpSurface(web))

        expect(refused._tag).toBe('SurfaceServiceUnavailable')

        const failing: StartCheckPostgres = () =>
          Effect.fail(new CheckPostgresUnavailable({ reason: 'cannot connect to the Docker daemon' }))

        const unavailable = yield* failure(bringUpSurface({ ...web, postgres: failing }))

        expect(unavailable._tag).toBe('SurfaceServiceUnavailable')
        expect(unavailable.message).toContain('cannot connect to the Docker daemon')
        expect(unavailable.message).toContain('Start Docker')
        expect(unavailable.message).toContain('sandbox.services')
        expect(unavailable.message).not.toContain('Runner')

        yield* Effect.scoped(bringUpSurface({ ...web, postgres }))

        const url = 'postgres://kitman:local@127.0.0.1:49200/kitman'

        expect(yield* read(`${web.checkout}/up-url`)).toBe(url)
        expect(yield* read(`${web.checkout}/prepare-url`)).toBe(url)
        expect(events).toEqual(['started', 'stopped'])
      })
    )
  )

  it.live('fails what runs against a Surface once up has exited', () =>
    live(
      Effect.gen(function* () {
        const web = yield* declared(
          commandSurface().replace('exec bun', () => '(sleep 1; echo out of memory; kill $$) & exec bun')
        )

        const running = yield* bringUpSurface(web)
        const error = yield* Effect.flip(whileUp(running, Effect.never))

        expect(error._tag).toBe('SurfaceLost')
        expect(error.message).toContain('out of memory')
      })
    )
  )
})

describe('capturing a Surface', () => {
  const targets = [
    { id: 'home', locator: { path: '/' } },
    { id: 'gone', locator: { path: '/gone' } }
  ]

  /** Captures `targets` with a `defineCapture` whose function is `run`, against an address nothing was brought up at. */
  const capturing = (
    run: string,
    options: { readonly variants?: string; readonly asked?: readonly string[]; readonly hook?: string } = {}
  ) =>
    Effect.gen(function* () {
      const web = yield* declared(
        commandSurface(
          `capture: ${options.hook ?? "{ module: './capture.ts' }"}, ${options.variants === undefined ? '' : `variants: ${options.variants}`}`
        ),
        {
          'capture.ts': `import { defineCapture } from '@kitman-sh/sdk/surface'
import { appendFileSync, writeFileSync } from 'node:fs'
export default defineCapture((input) => {
  appendFileSync('calls', JSON.stringify(input.variant) + '\\n')
  const { outDir, targets, variant } = input
  const shot = (target, file = target + '.png') => {
    writeFileSync(outDir + '/' + target + '.png', input.address)
    return { target, variant, status: 'captured', file, mediaType: 'image/png' }
  }
  return (${run})(input, shot)
})`,
          'answer.json':
            '{"captures":[{"target":"home","variant":{},"status":"missing","cause":"timeout"}],"problems":[]}'
        }
      )

      const outDir = `${yield* tempDirectory}/shots`

      const result = yield* captureSurface(
        { ...web, address: 'http://qa.example', stateDir: web.checkout, variables: {} },
        { targets, outDir, ...(options.asked === undefined ? undefined : { variants: options.asked }) }
      )

      return { ...result, outDir, checkout: web.checkout }
    })

  const all = '({ targets }, shot) => ({ captures: targets.map(({ id }) => shot(id)), problems: [] })'

  it.live('labels each capture with the name it was called for, though two variants are identical', () =>
    live(
      Effect.gen(function* () {
        const { captures, problems, outDir } = yield* capturing(all, {
          variants: '{ phone: { width: 390 }, narrow: { width: 390 } }'
        })

        expect(problems).toEqual([])
        expect(captures.map(({ target, variant }) => [target, variant])).toEqual([
          ['home', 'phone'],
          ['gone', 'phone'],
          ['home', 'narrow'],
          ['gone', 'narrow']
        ])
        expect(captures[0]).toMatchObject({ status: 'captured', mediaType: 'image/png' })

        const files = captures.flatMap(capture => (capture.status === 'captured' ? [capture.file] : []))

        expect(new Set(files).size).toBe(4)
        expect(yield* read(`${outDir}/narrow/home.png`)).toBe('http://qa.example')
      })
    )
  )

  it.live('captures only the variants asked for, and refuses one the Surface does not declare', () =>
    live(
      Effect.gen(function* () {
        const variants = '{ phone: { width: 390 }, desktop: { width: 1440 } }'
        const { captures } = yield* capturing(all, { variants, asked: ['desktop', 'desktop'] })

        expect(captures.map(({ variant }) => variant)).toEqual(['desktop', 'desktop'])

        const error = yield* Effect.flip(capturing(all, { variants, asked: ['tablet'] }))

        expect(error.message).toContain('tablet')
        expect(error.message).toContain('phone, desktop')
      })
    )
  )

  it.live('captures a Surface without variants once, labelled default', () =>
    live(
      Effect.gen(function* () {
        const { captures, checkout } = yield* capturing(all)

        expect(captures.map(({ variant }) => variant)).toEqual(['default', 'default'])
        expect(yield* read(`${checkout}/calls`)).toBe('{}\n')
      })
    )
  )

  it.live('drops a target it did not ask for and a second result for one, and misses one left out', () =>
    live(
      Effect.gen(function* () {
        const { captures, problems } = yield* capturing(
          `(_, shot) => ({
            captures: [shot('home'), { target: 'home', variant: {}, status: 'missing', cause: 'not_found' }, shot('other')],
            problems: []
          })`
        )

        expect(captures).toMatchObject([
          { target: 'home', status: 'captured' },
          { target: 'gone', status: 'missing', cause: 'tool_failed' }
        ])
        expect(problems.map(({ target, kind }) => [target, kind])).toEqual([
          ['home', 'tool_failed'],
          ['other', 'tool_failed'],
          ['gone', 'tool_failed']
        ])
        expect(problems[2]?.message).toContain('capture returned nothing for gone')
      })
    )
  )

  it.live('keeps the cause and problems the hook gives', () =>
    live(
      Effect.gen(function* () {
        const { captures, problems } = yield* capturing(
          `({ variant }, shot) => ({
            captures: [shot('home'), { target: 'gone', variant, status: 'missing', cause: 'not_found' }],
            problems: [{ target: 'home', kind: 'page_error', message: 'x is undefined' }]
          })`
        )

        expect(captures[1]).toEqual({ target: 'gone', variant: 'default', status: 'missing', cause: 'not_found' })
        expect(problems).toEqual([
          { target: 'home', variant: 'default', kind: 'page_error', message: 'x is undefined' }
        ])
      })
    )
  )

  it.live('takes a variant with its keys in another order, and drops a result for another variant', () =>
    live(
      Effect.gen(function* () {
        const { captures, problems } = yield* capturing(
          `(_, shot) => ({
            captures: [
              { ...shot('home'), variant: { scheme: 'dark', width: 390 } },
              { ...shot('gone'), variant: { scheme: 'light', width: 390 } }
            ],
            problems: []
          })`,
          { variants: "{ dark: { width: 390, scheme: 'dark' } }" }
        )

        expect(captures).toMatchObject([
          { target: 'home', variant: 'dark', status: 'captured' },
          { target: 'gone', variant: 'dark', status: 'missing', cause: 'tool_failed' }
        ])
        expect(problems).toMatchObject([{ target: 'gone', kind: 'tool_failed' }])
      })
    )
  )

  it.live('misses a target whose file is outside outDir or was never written', () =>
    live(
      Effect.gen(function* () {
        const { captures, problems } = yield* capturing(
          "(_, shot) => ({ captures: [shot('home', '../../secret.png'), shot('gone', 'nothing.png')], problems: [] })"
        )

        expect(captures).toMatchObject([
          { target: 'home', status: 'missing', cause: 'tool_failed' },
          { target: 'gone', status: 'missing', cause: 'tool_failed' }
        ])
        expect(problems.map(({ message }) => message)).toEqual([
          expect.stringContaining('outside outDir'),
          expect.stringContaining('does not exist')
        ])
      })
    )
  )

  it.live.each([
    ['throws', "() => { throw new Error('no browser') }", undefined, 'no browser'],
    ['answers with a cause its contract does not know', all, "{ command: 'cat answer.json' }", 'captures[0].cause: ']
  ] as const)('misses every target when the hook %s, saying why', ([, run, hook, said]) =>
    live(
      Effect.gen(function* () {
        const { captures, problems } = yield* capturing(run, hook === undefined ? {} : { hook })

        expect(captures).toEqual([
          { target: 'home', variant: 'default', status: 'missing', cause: 'tool_failed' },
          { target: 'gone', variant: 'default', status: 'missing', cause: 'tool_failed' }
        ])
        expect(problems).toMatchObject([{ variant: 'default', kind: 'tool_failed' }])
        expect(problems[0]?.message).toContain('surfaces.web.capture')
        expect(problems[0]?.message).toContain(said)
      })
    )
  )
})

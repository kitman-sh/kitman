import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import {
  RunFileRefused,
  type AddressRef,
  type CaptureRequest,
  type CaptureWorkUnit,
  type RunFileRecord,
  type RunnerExecutionBackend,
  type SurfaceDefinition,
  type WorkUnitOutcome
} from '@kitman/core'
import { Compression } from '@kitman/core/compression'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { RunnerRpcError } from '@kitman/live/rpc/runner'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Layer from 'effect/Layer'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import { surfaceStateRoot } from './agent-step-executor'
import { captureCache } from './capture-cache'
import { captureExecutor } from './capture-executor'
import type { StepSurfacesInput } from './step-surfaces'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a real server a capture hook's own process fetches
import { createServer } from 'node:http'
import { groupAlive, repositoryConfig, surfaceForge } from './surface.test-support'
import type { CheckRunFiles } from './verification-executor'

const services = Layer.mergeAll(BunServices.layer, Compression.layer)

const withHookTimeout = (ms: string) =>
  Layer.merge(services, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { KITMAN_SURFACE_HOOK_TIMEOUT_MS: ms } })))

const serve = `import { readFileSync, writeFileSync } from 'node:fs'
writeFileSync(process.env.TRACE + '/group', String(process.pid))
Bun.serve({ port: Number(process.env.PORT), fetch: () => new Response(readFileSync('page.txt', 'utf8')) })
`

/** Writes what the page says into a file for each target its locator does not call missing. */
const shoot = `import { appendFileSync, writeFileSync } from 'node:fs'
const { address, outDir, targets, variant } = JSON.parse(await Bun.stdin.text())
appendFileSync(process.env.TRACE + '/calls', JSON.stringify(variant) + '\\n')
if (variant.crash) process.exit(7)
if (variant.hang) {
  writeFileSync(process.env.TRACE + '/stuck', String(process.pid))
  await new Promise(() => setInterval(() => {}, 1000))
}
const page = await (await fetch(address)).text()
const captures = targets.map(({ id, locator }) => {
  if (locator.missing) return { target: id, variant, status: 'missing', cause: locator.missing }
  const file = encodeURIComponent(id) + '.png'
  writeFileSync(outDir + '/' + file, page + ' ' + id + ' ' + (variant.width ?? 'plain'))
  return { target: id, variant, status: 'captured', file, mediaType: 'image/png' }
})
const problems = targets.filter(({ locator }) => locator.noisy).map(({ id }) => ({ target: id, kind: 'page_error', message: 'it logged an error' }))
console.log(JSON.stringify({ captures, problems }))
`

const profile = (trace: string, more: string) => `{
  surfaces: {
    web: {
      up: { command: 'TRACE=${trace} exec bun serve.ts' },
      ports: ['PORT'],
      address: 'http://localhost:$PORT/',
      paths: ['apps/web/**'],
      ${more}
    }
  }
}`

const hook = (trace: string) => `capture: { command: 'TRACE=${trace} bun shoot.ts' },`

/** A repository whose `web` Surface has `more`, and a directory outside every checkout that its hooks leave a trace in. */
const repository = (more: (trace: string) => string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const trace = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-capture-trace-' })

    const forge = yield* surfaceForge(profile(trace, more(trace)), {
      base: { 'serve.ts': serve, 'shoot.ts': shoot, 'page.txt': 'base' },
      change: () => ({ 'page.txt': 'head' })
    })

    const read = (name: string) => fs.readFileString(`${trace}/${name}`).pipe(Effect.orElseSucceed(() => ''))

    return { ...forge, read }
  })

const work = (
  { origin, ref }: { readonly origin: string; readonly ref: CaptureRequest['surface'] },
  request: Omit<CaptureRequest, 'surface'>,
  whose: Partial<Pick<CaptureWorkUnit, 'id' | 'runId' | 'workspaceId'>> & { readonly repoBindingId?: string } = {}
): CaptureWorkUnit => ({
  kind: 'capture',
  id: whose.id ?? 'attempt-1',
  workspaceId: whose.workspaceId ?? 'workspace-1',
  runId: whose.runId ?? 'run-1',
  stepKey: 'shots',
  attempt: 1,
  lease: {
    leaseOwnerId: 'runner-a',
    runnerReplicaId: 'replica-a',
    leaseId: 'lease-1',
    attempt: 1,
    fencingToken: '1',
    capacitySlot: 'slot-1',
    leaseExpiresAt: '2999-01-01T00:00:00.000Z',
    lastHeartbeatAt: '2999-01-01T00:00:00.000Z'
  },
  repoBinding: {
    id: whose.repoBindingId ?? 'repo-1',
    provider: 'github',
    host: 'github.com',
    owner: 'kitman',
    name: 'demo',
    repositoryUrl: origin,
    defaultTargetBranch: 'main'
  },
  capture: { surface: { ...ref, repoBindingId: whose.repoBindingId ?? ref.repoBindingId }, ...request }
})

type Slot = Parameters<CheckRunFiles['createRunFile']>[0]

/** A Runner whose uploads Kitman answers with `refuse`'s error, where it gives one, and otherwise keeps. */
const runner = (
  definition: SurfaceDefinition,
  options: {
    readonly refuse?: (slot: Slot) => RunFileRefused | RunnerRpcError | undefined
    readonly approvedSurface?: StepSurfacesInput['approvedSurface']
    readonly prepareSecrets?: StepSurfacesInput['prepareSecrets']
    readonly checkBaseline?: Parameters<typeof captureExecutor>[0]['checkBaseline']
    readonly approveBaseline?: Parameters<typeof captureExecutor>[0]['approveBaseline']
    readonly postgres?: StepSurfacesInput['postgres']
    readonly cacheBytes?: number
    readonly sandbox?: RunnerExecutionBackend
  } = {}
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
    const slots: Slot[] = []
    const stored: string[] = []

    const record = (id: string, slot: Slot | undefined, status: RunFileRecord['status']): RunFileRecord => ({
      id,
      runId: 'run-1',
      step: slot?.step ?? '',
      name: slot?.name ?? '',
      contentType: slot?.contentType ?? '',
      kind: 'image',
      byteSize: slot?.byteSize ?? 0,
      sha256: slot?.sha256 ?? '',
      status
    })

    const runFiles: CheckRunFiles = {
      createRunFile: slot =>
        Effect.suspend(() => {
          const refused = options.refuse?.(slot)

          if (refused !== undefined) return Effect.fail(refused)
          slots.push(slot)
          const id = `file-${slots.length}`

          return Effect.succeed({
            file: record(id, slot, 'uploading'),
            upload: {
              kind: 'single' as const,
              url: `https://storage.test/${id}`,
              expiresAt: '2999-01-01T00:00:00.000Z'
            }
          })
        }),
      runFileParts: () => Effect.die('a capture is uploaded in one part'),
      completeRunFile: ({ fileId }) =>
        Effect.succeed(record(fileId, slots[Number(fileId.replace('file-', '')) - 1], 'available'))
    }

    const storage = HttpClient.make(request =>
      Effect.sync(() => {
        if (Predicate.isTagged(request.body, 'Uint8Array')) stored.push(new TextDecoder().decode(request.body.body))

        return HttpClientResponse.fromWeb(request, new Response(null, { headers: { etag: '"etag"' } }))
      })
    )

    const run = captureExecutor({
      surfaces: {
        rootDir,
        approvedSurface: options.approvedSurface ?? (() => Effect.succeed(definition)),
        prepareSecrets: options.prepareSecrets ?? (() => Effect.die('a Surface that names no Secrets asks for none')),
        ...(options.postgres === undefined ? undefined : { postgres: options.postgres })
      },
      checkBaseline: options.checkBaseline ?? (() => Effect.void),
      approveBaseline: options.approveBaseline ?? (() => Effect.die('a capture asks for no baseline')),
      cache: captureCache({ directory: `${rootDir}/captures`, maxBytes: options.cacheBytes ?? 0 }),
      sandbox: () => options.sandbox ?? 'host',
      runFiles,
      storage
    })

    const leftovers = fs.readDirectory(surfaceStateRoot(rootDir))

    /** The worktrees this Runner still has of any Run. */
    const worktrees = Effect.gen(function* () {
      const held = yield* fs.readDirectory(`${rootDir}/runs`)

      return (yield* Effect.forEach(held, runId => fs.readDirectory(`${rootDir}/runs/${runId}`))).flat()
    })

    /** Whether this Runner ever had a worktree of any Run. */
    const checkedOut = fs.exists(`${rootDir}/runs`)

    /** What the Runner's cache of baselines holds, by file. */
    const cached = Effect.gen(function* () {
      const directory = `${rootDir}/captures`

      if (!(yield* fs.exists(directory))) return []

      const files = yield* Effect.filter(yield* fs.readDirectory(directory, { recursive: true }), file =>
        Effect.map(fs.stat(`${directory}/${file}`), ({ type }) => type === 'File')
      )

      return yield* Effect.forEach(files, file => fs.readFileString(`${directory}/${file}`))
    })

    return { run, slots, stored, leftovers, worktrees, checkedOut, cached }
  })

const two = [
  { id: 'header', locator: { css: 'header' } },
  { id: 'footer', locator: { css: 'footer' } }
]

describe('a capture Step on a Runner', () => {
  it.live("captures each target in each variant at the ref's commit, and tears the Surface down", () =>
    Effect.gen(function* () {
      const repo = yield* repository(
        trace => `${hook(trace)} variants: { phone: { width: 390 }, desktop: { width: 1440 } }`
      )

      const { run, slots, stored, leftovers } = yield* runner(repo.definition)

      expect(yield* run(work(repo, { targets: two }))).toEqual({
        status: 'completed',
        capture: {
          variants: ['phone', 'desktop'],
          surface: { status: 'up' },
          captures: [
            { target: 'header', variant: 'phone', status: 'captured', fileId: 'file-1' },
            { target: 'footer', variant: 'phone', status: 'captured', fileId: 'file-2' },
            { target: 'header', variant: 'desktop', status: 'captured', fileId: 'file-3' },
            { target: 'footer', variant: 'desktop', status: 'captured', fileId: 'file-4' }
          ],
          problems: []
        }
      })
      expect(slots[0]).toMatchObject({
        lease: { workUnitId: 'attempt-1', leaseId: 'lease-1', fencingToken: '1' },
        step: 'shots',
        name: 'web-header-phone.png',
        caption: 'Surface web, target header, variant phone',
        contentType: 'image/png'
      })
      expect(stored).toEqual(['head header 390', 'head footer 390', 'head header 1440', 'head footer 1440'])
      expect(groupAlive(Number(yield* repo.read('group')))).toBe(false)
      expect(yield* leftovers).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('keeps the cause and problems of the hook, and the other variants of one that crashes', () =>
    Effect.gen(function* () {
      const repo = yield* repository(trace => `${hook(trace)} variants: { good: {}, bad: { crash: true } }`)
      const { run } = yield* runner(repo.definition)

      const targets = [
        { id: 'header', locator: { noisy: true } },
        { id: 'gone', locator: { missing: 'not_found' } }
      ]

      expect(yield* run(work(repo, { targets }))).toMatchObject({
        capture: {
          surface: { status: 'up' },
          captures: [
            { target: 'header', variant: 'good', status: 'captured' },
            { target: 'gone', variant: 'good', status: 'missing', cause: 'not_found' },
            { target: 'header', variant: 'bad', status: 'missing', cause: 'tool_failed' },
            { target: 'gone', variant: 'bad', status: 'missing', cause: 'tool_failed' }
          ],
          problems: [
            { variant: 'bad', kind: 'tool_failed' },
            { target: 'header', variant: 'good', kind: 'page_error', message: 'it logged an error' }
          ]
        }
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('leaves a target missing when Kitman refuses its file, and keeps the others under names of their own', () =>
    Effect.gen(function* () {
      const repo = yield* repository(hook)

      const { run, slots } = yield* runner(repo.definition, {
        refuse: slot =>
          slot.caption?.includes('target a b,') === true
            ? new RunFileRefused({ reason: 'too_large', limit: 1, actual: 2 })
            : undefined
      })

      const targets = ['a b', 'a/b', 'a:b'].map(id => ({ id, locator: {} }))

      expect(yield* run(work(repo, { targets }))).toMatchObject({
        status: 'completed',
        capture: {
          variants: ['default'],
          captures: [
            { target: 'a b', status: 'missing', cause: 'upload_refused' },
            { target: 'a/b', status: 'captured', fileId: 'file-1' },
            { target: 'a:b', status: 'captured', fileId: 'file-2' }
          ],
          problems: [{ target: 'a b', variant: 'default', kind: 'upload_refused' }]
        }
      })
      expect(new Set(slots.map(({ name }) => name)).size).toBe(2)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('reports nothing once its lease is refused', () =>
    Effect.gen(function* () {
      const repo = yield* repository(hook)

      const { run } = yield* runner(repo.definition, {
        refuse: () =>
          new RunnerRpcError({ code: 'stale_lease', message: 'The lease is no longer current', status: 409 })
      })

      expect(yield* run(work(repo, { targets: two }))).toEqual({ status: 'settled' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('fails, bringing nothing up, for a variant or capture hook the Surface does not declare', () =>
    Effect.gen(function* () {
      const repo = yield* repository(trace => `${hook(trace)} variants: { phone: {} }`)
      const bare = yield* repository(() => '')

      const undeclared = yield* (yield* runner(repo.definition)).run(work(repo, { targets: two, variants: ['tablet'] }))

      const uncapturable = yield* (yield* runner(bare.definition)).run(work(bare, { targets: two }))

      expect(undeclared).toMatchObject({
        status: 'failed',
        failureClass: 'SurfaceCaptureRefused',
        failureSummary: expect.stringContaining('declares no variant tablet')
      })
      expect(uncapturable).toMatchObject({
        status: 'failed',
        failureClass: 'SurfaceCaptureRefused',
        failureSummary: expect.stringContaining('Surface web cannot be captured: it declares no capture hook')
      })
      expect(yield* repo.read('group')).toBe('')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('fails with the refusal when Kitman does not approve the Surface', () =>
    Effect.gen(function* () {
      const repo = yield* repository(hook)

      const { run } = yield* runner(repo.definition, {
        approvedSurface: () =>
          Effect.fail(new RunnerRpcError({ code: 'SurfaceDefinitionMismatch', message: 'It changed', status: 409 }))
      })

      expect(yield* run(work(repo, { targets: two }))).toEqual({
        status: 'failed',
        failureSummary: 'It changed',
        failureClass: 'SurfaceDefinitionMismatch'
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live.each(['srt', 'docker'] as const)(
    'runs nothing of the commit on the host of a Runner whose agents run in %s',
    sandbox =>
      Effect.gen(function* () {
        const repo = yield* repository(hook)
        const { origin } = repo
        const setup = { command: `touch ${origin}/ran-setup` }
        const { run } = yield* runner({ ...repo.definition, setup }, { sandbox })
        const fs = yield* FileSystem.FileSystem

        expect(yield* run(work(repo, { targets: two }))).toEqual({
          status: 'failed',
          failureClass: 'SurfaceSandboxUnsupported',
          failureSummary: expect.stringContaining(`this Runner runs its Steps in ${sandbox}`)
        })
        expect(yield* fs.exists(`${origin}/ran-setup`)).toBe(false)
        expect(yield* repo.read('group')).toBe('')
        expect(yield* repo.read('calls')).toBe('')
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('ends a capture hook that never answers, leaving its targets missing and the other variants kept', () =>
    Effect.gen(function* () {
      const repo = yield* repository(trace => `${hook(trace)} variants: { good: {}, stuck: { hang: true } }`)
      const { run } = yield* runner(repo.definition)

      expect(yield* run(work(repo, { targets: two }))).toMatchObject({
        status: 'completed',
        capture: {
          surface: { status: 'up' },
          captures: [
            { target: 'header', variant: 'good', status: 'captured' },
            { target: 'footer', variant: 'good', status: 'captured' },
            { target: 'header', variant: 'stuck', status: 'missing', cause: 'tool_failed' },
            { target: 'footer', variant: 'stuck', status: 'missing', cause: 'tool_failed' }
          ],
          problems: [
            {
              variant: 'stuck',
              kind: 'tool_failed',
              message: expect.stringContaining('KITMAN_SURFACE_HOOK_TIMEOUT_MS')
            }
          ]
        }
      })
      expect(groupAlive(Number(yield* repo.read('stuck')))).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(withHookTimeout('5000')))
  )

  const notUp = (stage: string, problem: string) => ({
    status: 'completed',
    capture: {
      variants: ['phone', 'desktop'],
      surface: { status: 'not_up', stage, problem: expect.stringContaining(problem) },
      captures: ['phone', 'desktop'].flatMap(variant =>
        ['header', 'footer'].map(target => ({ target, variant, status: 'missing', cause: 'not_up' }))
      ),
      problems: []
    }
  })

  const variants = 'variants: { phone: {}, desktop: {} },'

  it.live.each([
    ['ready', `ready: { command: 'exit 1' }`, 'its ready hook failed'],
    [
      'prepare',
      `prepare: { command: ${encodeUnknownJsonStringSync('echo \'{"problems":[{"message":"no seed"}]}\'')} }`,
      'no seed'
    ]
  ] as const)(
    'reports the Surface not up at %s when that hook fails, running no capture hook',
    ([stage, more, problem]) =>
      Effect.gen(function* () {
        const repo = yield* repository(trace => `${hook(trace)} ${variants} ${more}`)
        const { run, leftovers } = yield* runner(repo.definition)

        expect(yield* run(work(repo, { targets: two }))).toEqual(notUp(stage, problem))
        expect(yield* repo.read('calls')).toBe('')
        expect(yield* leftovers).toEqual([])
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.merge(
            services,
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { KITMAN_SURFACE_READY_TIMEOUT_MS: '1500' } }))
          )
        )
      )
  )

  it.live(
    'reports the stage of a commit it cannot check out, a setup that fails, a service it lacks and an up that ends',
    () =>
      Effect.gen(function* () {
        const repo = yield* repository(trace => `${hook(trace)} ${variants}`)
        const { definition } = repo
        const absent = { ...repo, ref: { ...repo.ref, commit: 'f'.repeat(40) } }

        const outcome = (changed: SurfaceDefinition, from = repo) =>
          Effect.flatMap(runner(changed), ({ run }) => run(work(from, { targets: two })))

        expect(yield* outcome(definition, absent)).toEqual(notUp('checkout', ''))
        expect(yield* outcome({ ...definition, setup: { command: 'echo no install; exit 4' } })).toEqual(
          notUp('setup', '')
        )
        expect(yield* outcome({ ...definition, postgres: true })).toEqual(notUp('services', 'Postgres'))
        expect(yield* outcome({ ...definition, up: { command: 'exit 3' } })).toEqual(notUp('up', 'exited with code 3'))
        expect(yield* repo.read('calls')).toBe('')
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('reports the Surface not up at prepare when its prepare hook never answers', () =>
    Effect.gen(function* () {
      const repo = yield* repository(trace => `${hook(trace)} ${variants} prepare: { command: 'sleep 600' }`)
      const { run } = yield* runner(repo.definition)

      expect(yield* run(work(repo, { targets: two }))).toEqual(notUp('prepare', 'did not end within 1500 ms'))
    }).pipe(Effect.scoped, Effect.provide(withHookTimeout('1500')))
  )

  it.live('reports the Surface not up at prepare when Kitman refuses a Secret it names', () =>
    Effect.gen(function* () {
      const repo = yield* repository(
        trace => `${hook(trace)} ${variants} prepare: { command: 'exit 9', secrets: ['QA_PASSWORD'] }`
      )

      const { run } = yield* runner(repo.definition, {
        prepareSecrets: () =>
          Effect.succeed({
            values: {},
            refused: [{ name: 'QA_PASSWORD', code: 'secret_missing', message: 'QA_PASSWORD is refused' }]
          })
      })

      expect(yield* run(work(repo, { targets: two }))).toEqual(notUp('prepare', 'QA_PASSWORD is refused'))
      expect(yield* repo.read('group')).toBe('')
    }).pipe(Effect.scoped, Effect.provide(services))
  )
})

/** Serves each page in `pages`, and notes each time it comes up: its port, its checkout and its process group. */
const servePages = `import { appendFileSync, existsSync, readFileSync } from 'node:fs'
appendFileSync(process.env.TRACE + '/ups', JSON.stringify({ port: process.env.PORT, checkout: process.cwd(), group: process.pid }) + '\\n')
Bun.serve({
  port: Number(process.env.PORT),
  fetch: request => {
    const page = 'pages' + new URL(request.url).pathname + '.txt'
    return existsSync(page) ? new Response(readFileSync(page, 'utf8')) : new Response('', { status: 404 })
  }
})
`

/** Captures each page, waiting first for as many Surfaces to have come up as the locator says. */
const shootPages = `import { readFileSync, writeFileSync } from 'node:fs'
const { address, outDir, stateDir, targets, variant } = JSON.parse(await Bun.stdin.text())
const captures = []
for (const { id, locator } of targets) {
  while (readFileSync(process.env.TRACE + '/ups', 'utf8').trim().split('\\n').length < (locator.beside ?? 1)) await Bun.sleep(50)
  const page = await fetch(address + locator.path)
  if (!page.ok) {
    captures.push({ target: id, variant, status: 'missing', cause: locator.flaky ? 'tool_failed' : 'not_found' })
    continue
  }
  writeFileSync(outDir + '/' + id + '.png', (await page.text()) + ' ' + (variant.width ?? 'plain') + (locator.leaks ? readFileSync(stateDir + '/session', 'utf8') : ''))
  captures.push({ target: id, variant, status: 'captured', file: id + '.png', mediaType: 'image/png' })
}
console.log(JSON.stringify({ captures, problems: [] }))
`

const pagesProfile = (trace: string, more: string) => `{
  surfaces: {
    web: {
      up: { command: 'TRACE=${trace} exec bun serve.ts' },
      ports: ['PORT'],
      address: 'http://localhost:$PORT',
      capture: { command: 'TRACE=${trace} bun shoot.ts' },
      paths: ['pages/**'],
      ${more}
    }
  }
}`

const Up = Schema.fromJsonString(Schema.Struct({ port: Schema.String, checkout: Schema.String, group: Schema.Finite }))

/** A repository whose `web` Surface serves the pages `home` and `about`, with every time it came up. */
const pages = (more = '') =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const trace = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-baseline-trace-' })

    const forge = yield* surfaceForge(pagesProfile(trace, more), {
      base: {
        'serve.ts': servePages,
        'shoot.ts': shootPages,
        'pages/home.txt': 'base home',
        'pages/about.txt': 'base about'
      },
      change: () => ({ 'pages/home.txt': 'head home' })
    })

    const ups = Effect.gen(function* () {
      const text = yield* fs.readFileString(`${trace}/ups`).pipe(Effect.orElseSucceed(() => ''))

      return yield* Effect.forEach(
        text.split('\n').filter(line => line !== ''),
        line => Schema.decodeEffect(Up)(line)
      )
    })

    const configWith = (changed: string) => repositoryConfig(pagesProfile(trace, changed))

    return { ...forge, base: forge.ref.baseCommit, ups, configWith }
  })

type Pages = Effect.Success<ReturnType<typeof pages>>

const home = { id: 'home', locator: { path: '/home' } }

const about = { id: 'about', locator: { path: '/about' } }

/** What the capture hook of `deployable` saw of its place, which it writes down on each call. */
const Seen = Schema.fromJsonString(
  Schema.Struct({
    address: Schema.String,
    variables: Schema.Array(Schema.String),
    stateDir: Schema.String,
    state: Schema.Array(Schema.String),
    page: Schema.String,
    isSetUp: Schema.Boolean,
    ports: Schema.Array(Schema.String)
  })
)

const shootDeployed = `import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { defineCapture } from '@kitman-sh/sdk/surface'
export default defineCapture(async ({ address, stateDir, outDir, targets, variant }) => {
  const { KITMAN_SURFACE_ADDRESS, KITMAN_SURFACE_STATE, PORT, POSTGRES_URL } = process.env
  appendFileSync(readFileSync('trace', 'utf8') + '/calls', JSON.stringify({
    address,
    variables: [KITMAN_SURFACE_ADDRESS, KITMAN_SURFACE_STATE],
    stateDir,
    state: readdirSync(stateDir),
    page: readFileSync('page.txt', 'utf8'),
    isSetUp: existsSync('installed'),
    ports: [PORT, POSTGRES_URL].filter(value => value !== undefined)
  }) + '\\n')
  const shown = await (await fetch(address)).text()
  return {
    captures: targets.map(({ id }) => {
      writeFileSync(outDir + '/' + id + '.png', shown)
      return { target: id, variant, status: 'captured', file: id + '.png', mediaType: 'image/png' }
    }),
    problems: []
  }
})
`

/** A Surface that names a Secret and a Postgres, and each of whose hooks but `capture` leaves a marker file. */
const deployable = (setup: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const trace = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-address-trace-' })
    const marking = (hook: string) => `{ command: 'touch ${trace}/${hook}' }`

    const forge = yield* surfaceForge(
      `{
        sandbox: { services: [{ kind: 'postgres', surfaces: ['web'] }] },
        commands: { setup: ${encodeUnknownJsonStringSync(setup)} },
        surfaces: {
          web: {
            up: ${marking('up')},
            ports: ['PORT'],
            address: 'http://localhost:$PORT/',
            ready: ${marking('ready')},
            prepare: { command: 'touch ${trace}/prepare', secrets: ['QA_PASSWORD'] },
            capture: { module: './shoot.ts' },
            paths: ['apps/web/**']
          }
        }
      }`,
      {
        base: { 'shoot.ts': shootDeployed, 'page.txt': 'base', trace },
        change: () => ({ 'page.txt': 'head' })
      }
    )

    const seen = Effect.gen(function* () {
      const calls = yield* fs.readFileString(`${trace}/calls`)

      return yield* Effect.forEach(calls.trim().split('\n'), line => Schema.decodeEffect(Seen)(line))
    })

    const at = (url: string): AddressRef => {
      const { commit: _commit, ...approved } = forge.ref

      return { kind: 'address', ...approved, url }
    }

    return { ...forge, at, seen, traces: fs.readDirectory(trace) }
  })

const decodeListening = Schema.decodeUnknownEffect(Schema.Struct({ port: Schema.Int }))

/** A deployed page that answers with its path. */
const deployedPage = Effect.gen(function* () {
  const server = yield* Effect.acquireRelease(
    Effect.sync(() => createServer((request, response) => response.end(`deployed ${request.url ?? ''}`))),
    listening => Effect.sync(() => void listening.close())
  )

  yield* Effect.callback<void>(resume => void server.listen(0, '127.0.0.1', () => resume(Effect.void)))
  const { port } = yield* decodeListening(server.address())

  return { origin: `http://127.0.0.1:${port}` }
})

describe('a capture Step of a deployed address on a Runner', () => {
  it.live('runs the capture hook alone, from the commit the Surface was approved at, and asks for no Secret', () =>
    Effect.gen(function* () {
      const repo = yield* deployable('touch installed')
      const { origin } = yield* deployedPage
      const url = `${origin}/app`
      const asked: unknown[] = []

      const { run, stored, leftovers, worktrees } = yield* runner(repo.definition, {
        approvedSurface: (_work, ref) => {
          asked.push(ref)

          return Effect.succeed(repo.definition)
        },
        prepareSecrets: () => Effect.die('a capture of an address asks for no Secret'),
        postgres: () => Effect.die('a capture of an address starts no service')
      })

      yield* repo.advance({ 'page.txt': 'a later push to the target branch' })

      expect(yield* run(work({ origin: repo.origin, ref: repo.at(url) }, { targets: two }))).toEqual({
        status: 'completed',
        capture: {
          variants: ['default'],
          surface: { status: 'up' },
          captures: [
            { target: 'header', variant: 'default', status: 'captured', fileId: 'file-1' },
            { target: 'footer', variant: 'default', status: 'captured', fileId: 'file-2' }
          ],
          problems: []
        }
      })
      expect(repo.definition).toMatchObject({ postgres: true, secrets: ['QA_PASSWORD'] })
      expect(stored).toEqual(['deployed /app', 'deployed /app'])

      const [call, ...others] = yield* repo.seen

      expect(others).toEqual([])
      expect(call).toMatchObject({ address: url, state: [], page: 'base', isSetUp: true, ports: [] })
      expect(call?.variables).toEqual([url, call?.stateDir])
      expect(yield* repo.traces).toEqual(['calls'])
      expect(asked).toEqual([{ ...repo.ref, commit: repo.ref.baseCommit }])
      expect(yield* leftovers).toEqual([])
      expect(yield* worktrees).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live.each([
    ['setup', 'exit 3', undefined],
    ['checkout', 'touch installed', 'f'.repeat(40)]
  ] as const)('is not up at %s when that fails, and runs no hook', ([stage, setup, baseCommit]) =>
    Effect.gen(function* () {
      const repo = yield* deployable(setup)
      const ref = { ...repo.at('http://127.0.0.1:9/'), ...(baseCommit === undefined ? undefined : { baseCommit }) }
      const { run } = yield* runner(repo.definition)

      expect(yield* run(work({ origin: repo.origin, ref }, { targets: two }))).toMatchObject({
        status: 'completed',
        capture: {
          surface: { status: 'not_up', stage },
          captures: [
            { target: 'header', status: 'missing', cause: 'not_up' },
            { target: 'footer', status: 'missing', cause: 'not_up' }
          ],
          problems: []
        }
      })
      expect(yield* repo.traces).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )
})

/** The Step `captureBaseline` starts for `targets` at the repository's base, or at `commit`. */
const baselineWork = (
  repo: Pages,
  request: {
    readonly targets?: CaptureRequest['targets']
    readonly variants?: readonly string[]
    readonly remove?: readonly string[]
    readonly commit?: string
  } = {},
  whose: Parameters<typeof work>[2] = {}
) => {
  const commit = request.commit ?? repo.base

  return work(
    { origin: repo.origin, ref: { ...repo.ref, baseCommit: commit, commit } },
    {
      targets: request.targets ?? [home],
      variants: request.variants ?? ['default'],
      baseline: { remove: request.remove ?? [] }
    },
    whose
  )
}

const approving =
  (secretVersions: Readonly<Record<string, string>> = {}) =>
  () =>
    Effect.succeed({ secretVersions })

const caching = { cacheBytes: 1024 ** 2 }

const capturesOf = (outcome: WorkUnitOutcome | { readonly status: 'settled' }) =>
  outcome.status === 'completed' ? outcome.capture?.captures : undefined

const neverAnswers = Layer.merge(
  services,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: { KITMAN_SURFACE_READY_TIMEOUT_MS: '1500' } }))
)

describe('a captureBaseline Step on a Runner', () => {
  it.live('captures the given commit from a worktree and port of its own beside the head, and removes both', () =>
    Effect.gen(function* () {
      const repo = yield* pages()

      const { run, stored, slots, leftovers, worktrees } = yield* runner(repo.definition, {
        approveBaseline: approving()
      })

      const beside = [{ id: 'home', locator: { path: '/home', beside: 2 } }]

      const [head, base] = yield* Effect.all(
        [
          run(work(repo, { targets: beside }, { id: 'attempt-head' })),
          run(baselineWork(repo, { targets: beside }, { id: 'attempt-base' }))
        ],
        { concurrency: 2 }
      )

      const captured = [{ target: 'home', variant: 'default', status: 'captured' }]

      expect(head).toMatchObject({ capture: { surface: { status: 'up' }, captures: captured } })
      expect(base).toMatchObject({ capture: { surface: { status: 'up' }, captures: captured, variants: ['default'] } })
      expect(stored.toSorted()).toEqual(['base home plain', 'head home plain'])
      expect(slots.map(({ lease }) => lease.workUnitId).toSorted()).toEqual(['attempt-base', 'attempt-head'])

      const ups = yield* repo.ups

      expect(ups).toHaveLength(2)
      expect(new Set(ups.map(({ port }) => port)).size).toBe(2)
      expect(new Set(ups.map(({ checkout }) => checkout)).size).toBe(2)
      expect(ups.filter(({ group }) => groupAlive(group))).toEqual([])
      expect(yield* worktrees).toEqual([])
      expect(yield* leftovers).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('captures the pinned commit with the config of that commit once the target branch has moved on', () =>
    Effect.gen(function* () {
      const repo = yield* pages('variants: { phone: { width: 390 } }')

      const later = yield* repo.advance({
        'kitman.config.ts': repo.configWith('variants: { phone: { width: 500 } }'),
        'pages/home.txt': 'later home'
      })

      const approved: unknown[] = []

      const { run, stored } = yield* runner(repo.definition, {
        approvedSurface: () => Effect.die('a baseline does not use the definition of another commit'),
        approveBaseline: (_work, definition) =>
          Effect.sync(() => {
            approved.push(definition)

            return { secretVersions: {} }
          })
      })

      const at = (commit: string, id: string) => run(baselineWork(repo, { commit, variants: ['phone'] }, { id }))

      expect(yield* at(repo.base, 'attempt-1')).toMatchObject({ capture: { captures: [{ status: 'captured' }] } })
      expect(yield* at(later, 'attempt-2')).toMatchObject({ capture: { captures: [{ status: 'captured' }] } })
      expect(stored).toEqual(['base home 390', 'later home 500'])
      expect(approved).toEqual([repo.definition, { ...repo.definition, variants: { phone: { width: 500 } } }])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('brings nothing up for a baseline it captured before, and keeps the files as those of the new Step', () =>
    Effect.gen(function* () {
      const repo = yield* pages()

      const { run, slots, stored, worktrees } = yield* runner(repo.definition, {
        ...caching,
        approveBaseline: approving()
      })

      const targets = [home, { id: 'gone', locator: { path: '/gone' } }]

      const captures = (fileId: string) => [
        { target: 'home', variant: 'default', status: 'captured', fileId },
        { target: 'gone', variant: 'default', status: 'missing', cause: 'not_found' }
      ]

      const first = yield* run(baselineWork(repo, { targets }, { id: 'attempt-1', runId: 'run-1' }))
      const second = yield* run(baselineWork(repo, { targets }, { id: 'attempt-2', runId: 'run-2' }))

      expect(capturesOf(first)).toEqual(captures('file-1'))
      expect(capturesOf(second)).toEqual(captures('file-2'))
      expect(yield* repo.ups).toHaveLength(1)
      expect(stored).toEqual(['base home plain', 'base home plain'])
      expect(slots.map(({ lease }) => lease.workUnitId)).toEqual(['attempt-1', 'attempt-2'])
      expect(yield* worktrees).toEqual([])

      yield* run(baselineWork(repo, { targets: [home] }, { id: 'attempt-3' }))
      yield* run(baselineWork(repo, { targets: [{ id: 'home', locator: { path: '/about' } }] }, { id: 'attempt-4' }))
      yield* run(baselineWork(repo, { targets }, { id: 'attempt-5', workspaceId: 'workspace-2' }))

      expect(yield* repo.ups).toHaveLength(4)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  const password = 'hunter2-is-the-password'

  const preparing = `prepare: { command: ${encodeUnknownJsonStringSync(
    'printf %s "$QA_PASSWORD" > "$KITMAN_SURFACE_STATE/session"; echo \'{"problems":[]}\''
  )}, secrets: ['QA_PASSWORD'] }`

  /** A Runner given `version` of the Secret `web` is prepared with, whatever `version` says when it asks. */
  const prepared = (repo: Pages, version: () => string) =>
    runner(repo.definition, {
      ...caching,
      approveBaseline: () => Effect.sync(() => ({ secretVersions: { QA_PASSWORD: version() } })),
      prepareSecrets: () => Effect.succeed({ values: { QA_PASSWORD: password }, refused: [] })
    })

  it.live('shares no baseline between two RepoBindings of one repository, and caches no Secret value', () =>
    Effect.gen(function* () {
      const repo = yield* pages(preparing)
      const { run, cached } = yield* prepared(repo, () => 'v1')

      yield* run(baselineWork(repo, {}, { id: 'attempt-1', repoBindingId: 'repo-1' }))
      yield* run(baselineWork(repo, {}, { id: 'attempt-2', repoBindingId: 'repo-2' }))
      expect(yield* repo.ups).toHaveLength(2)

      yield* run(baselineWork(repo, {}, { id: 'attempt-3', repoBindingId: 'repo-1' }))
      yield* run(baselineWork(repo, {}, { id: 'attempt-4', repoBindingId: 'repo-2' }))
      expect(yield* repo.ups).toHaveLength(2)

      const files = yield* cached

      expect(files).toHaveLength(4)
      expect(files.filter(text => text.includes(password))).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('captures again once a Secret its prepare hook names is rotated, and caches no Secret value', () =>
    Effect.gen(function* () {
      const repo = yield* pages(preparing)
      let version = 'v1'
      const { run, cached } = yield* prepared(repo, () => version)

      yield* run(baselineWork(repo, {}, { id: 'attempt-1' }))
      yield* run(baselineWork(repo, {}, { id: 'attempt-2' }))
      expect(yield* repo.ups).toHaveLength(1)

      version = 'v2'
      yield* run(baselineWork(repo, {}, { id: 'attempt-3' }))
      expect(yield* repo.ups).toHaveLength(2)

      const files = yield* cached

      expect(files).toHaveLength(4)
      expect(files.filter(text => text.includes(password))).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('caches no capture whose file holds a Secret value, and none a tool failed to take', () =>
    Effect.gen(function* () {
      const repo = yield* pages(preparing)
      const { run, cached, stored } = yield* prepared(repo, () => 'v1')
      const leaking = [{ id: 'home', locator: { path: '/home', leaks: true } }]

      yield* run(baselineWork(repo, { targets: leaking }, { id: 'attempt-1' }))
      expect(stored).toEqual([`base home plain${password}`])

      yield* run(
        baselineWork(repo, { targets: [{ id: 'x', locator: { path: '/x', flaky: true } }] }, { id: 'attempt-2' })
      )
      expect(yield* cached).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('gives a target the base lacks as missing, and every target of a Surface it does not declare', () =>
    Effect.gen(function* () {
      const repo = yield* pages()
      const approved: unknown[] = []

      const { run, worktrees } = yield* runner(repo.definition, {
        approveBaseline: (_work, definition) =>
          Effect.sync(() => {
            approved.push(definition)

            return { secretVersions: {} }
          })
      })

      const added = { id: 'added', locator: { path: '/added' } }

      expect(yield* run(baselineWork(repo, { targets: [home, added] }, { id: 'attempt-1' }))).toMatchObject({
        capture: {
          surface: { status: 'up' },
          captures: [
            { target: 'home', status: 'captured' },
            { target: 'added', status: 'missing', cause: 'not_found' }
          ]
        }
      })

      const undeclared = yield* repo.advance({ 'kitman.config.ts': repositoryConfig('{}') })
      const message = `The repository declares no Surface web at ${undeclared}`

      expect(
        yield* run(
          baselineWork(
            repo,
            { commit: undeclared, targets: [home, about], variants: ['phone', 'desktop'] },
            { id: 'attempt-2' }
          )
        )
      ).toEqual({
        status: 'completed',
        capture: {
          variants: ['phone', 'desktop'],
          surface: { status: 'not_up', stage: 'checkout', problem: message },
          captures: ['phone', 'desktop'].flatMap(variant =>
            ['home', 'about'].map(target => ({ target, variant, status: 'missing', cause: 'not_found' }))
          ),
          problems: [{ kind: 'not_found', message }]
        }
      })
      expect(approved).toEqual([repo.definition, null])
      expect(yield* repo.ups).toHaveLength(1)
      expect(yield* worktrees).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('leaves the targets of a variant the base does not declare missing, and captures the others', () =>
    Effect.gen(function* () {
      const repo = yield* pages('variants: { phone: { width: 390 } }')
      const { run, stored } = yield* runner(repo.definition, { approveBaseline: approving() })

      expect(yield* run(baselineWork(repo, { variants: ['phone', 'watch'] }))).toMatchObject({
        status: 'completed',
        capture: {
          surface: { status: 'up' },
          captures: [
            { target: 'home', variant: 'phone', status: 'captured' },
            { target: 'home', variant: 'watch', status: 'missing', cause: 'unsupported' }
          ],
          problems: [{ variant: 'watch', kind: 'unsupported' }]
        }
      })
      expect(stored).toEqual(['base home 390'])

      expect(yield* run(baselineWork(repo, { variants: ['watch'] }, { id: 'attempt-2' }))).toMatchObject({
        status: 'completed',
        capture: { surface: { status: 'not_up' }, captures: [{ status: 'missing', cause: 'unsupported' }] }
      })
      expect(yield* repo.ups).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live.each([
    ['ready', `ready: { command: 'exit 1' }`],
    ['up', `up: { command: 'exit 3' }`],
    ['prepare', `prepare: { command: ${encodeUnknownJsonStringSync('echo \'{"problems":[{"message":"no seed"}]}\'')} }`]
  ] as const)('reports a base that fails at %s as not up, caches nothing and leaves nothing behind', ([stage, more]) =>
    Effect.gen(function* () {
      const repo = yield* pages(more)

      const { run, worktrees, leftovers, cached } = yield* runner(repo.definition, {
        ...caching,
        approveBaseline: approving()
      })

      expect(yield* run(baselineWork(repo, { targets: [home, about] }))).toEqual({
        status: 'completed',
        capture: {
          variants: ['default'],
          surface: { status: 'not_up', stage, problem: expect.any(String) },
          captures: ['home', 'about'].map(target => ({
            target,
            variant: 'default',
            status: 'missing',
            cause: 'not_up'
          })),
          problems: []
        }
      })
      expect((yield* repo.ups).filter(({ group }) => groupAlive(group))).toEqual([])
      expect(yield* worktrees).toEqual([])
      expect(yield* leftovers).toEqual([])
      expect(yield* cached).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(neverAnswers))
  )

  it.live('deletes the files remove names before setup, and shares no cache entry with a call without it', () =>
    Effect.gen(function* () {
      const repo = yield* pages()
      const { run, worktrees } = yield* runner(repo.definition, { ...caching, approveBaseline: approving() })
      const targets = [home, about]
      const removing = { targets, remove: ['pages/about.txt'] }
      const cause = { status: 'missing', cause: 'not_found' }

      for (const round of ['first', 'again']) {
        expect(capturesOf(yield* run(baselineWork(repo, removing, { id: `${round}-removed` })))).toMatchObject([
          { target: 'home', status: 'captured' },
          { target: 'about', ...cause }
        ])
        expect(capturesOf(yield* run(baselineWork(repo, { targets }, { id: `${round}-whole` })))).toMatchObject([
          { target: 'home', status: 'captured' },
          { target: 'about', status: 'captured' }
        ])
        expect(yield* repo.ups).toHaveLength(2)
      }

      expect(yield* worktrees).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('deletes them before setup, whose failure leaves the base not up at that stage', () =>
    Effect.gen(function* () {
      const repo = yield* pages()
      const { run, worktrees } = yield* runner(repo.definition, { approveBaseline: approving() })

      const commit = yield* repo.advance({
        'kitman.config.ts': repo
          .configWith('')
          .replace('surfaces:', () => "commands: { setup: 'test ! -e pages/about.txt' },\n  surfaces:")
      })

      expect(
        yield* run(baselineWork(repo, { commit, remove: ['pages/about.txt'] }, { id: 'attempt-1' }))
      ).toMatchObject({ capture: { surface: { status: 'up' } } })
      expect(yield* run(baselineWork(repo, { commit }, { id: 'attempt-2' }))).toMatchObject({
        status: 'completed',
        capture: { surface: { status: 'not_up', stage: 'setup' }, captures: [{ status: 'missing', cause: 'not_up' }] }
      })
      expect(yield* repo.ups).toHaveLength(1)
      expect(yield* worktrees).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('fails, naming the file, when remove names one the commit does not have', () =>
    Effect.gen(function* () {
      const repo = yield* pages()
      const { run, worktrees } = yield* runner(repo.definition, { approveBaseline: approving() })

      for (const [index, path] of ['pages/gone.txt', 'pages', '../outside.txt', '/etc/hostname'].entries())
        expect(
          yield* run(baselineWork(repo, { remove: ['pages/home.txt', path] }, { id: `attempt-${index}` }))
        ).toMatchObject({
          status: 'failed',
          failureClass: 'SurfaceCaptureRefused',
          failureSummary: expect.stringContaining(`remove names ${path}, which is no file`)
        })

      expect(yield* repo.ups).toEqual([])
      expect(yield* worktrees).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('fails, checking nothing out and reading no config, when Kitman refuses the commit', () =>
    Effect.gen(function* () {
      const repo = yield* pages()
      const commit = yield* repo.advance({ 'kitman.config.ts': 'export default "no profile"' })
      const asked = baselineWork(repo, { commit })

      const refused = yield* runner(repo.definition, {
        checkBaseline: () =>
          Effect.fail(new RunnerRpcError({ code: 'SurfaceCommitRefused', message: 'Not on main', status: 409 }))
      })

      expect(yield* refused.run(asked)).toEqual({
        status: 'failed',
        failureClass: 'SurfaceCommitRefused',
        failureSummary: 'Not on main'
      })
      expect(yield* refused.checkedOut).toBe(false)

      const allowed = yield* runner(repo.definition)

      expect(yield* allowed.run(asked)).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringContaining('kitman.config.ts')
      })
      expect(yield* allowed.checkedOut).toBe(true)
      expect(yield* repo.ups).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )
})

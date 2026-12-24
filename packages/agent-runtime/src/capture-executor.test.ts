import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import {
  RunFileRefused,
  type CaptureRequest,
  type CaptureWorkUnit,
  type RunFileRecord,
  type RunnerExecutionBackend,
  type SurfaceDefinition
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
import { surfaceStateRoot } from './agent-step-executor'
import { captureExecutor } from './capture-executor'
import type { StepSurfacesInput } from './step-surfaces'
import { groupAlive, surfaceForge } from './surface.test-support'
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
  request: Omit<CaptureRequest, 'surface'>
): CaptureWorkUnit => ({
  kind: 'capture',
  id: 'attempt-1',
  runId: 'run-1',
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
    id: 'repo-1',
    provider: 'github',
    host: 'github.com',
    owner: 'kitman',
    name: 'demo',
    repositoryUrl: origin,
    defaultTargetBranch: 'main'
  },
  capture: { surface: ref, ...request }
})

type Slot = Parameters<CheckRunFiles['createRunFile']>[0]

/** A Runner whose uploads Kitman answers with `refuse`'s error, where it gives one, and otherwise keeps. */
const runner = (
  definition: SurfaceDefinition,
  options: {
    readonly refuse?: (slot: Slot) => RunFileRefused | RunnerRpcError | undefined
    readonly approvedSurface?: StepSurfacesInput['approvedSurface']
    readonly prepareSecrets?: StepSurfacesInput['prepareSecrets']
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
        prepareSecrets: options.prepareSecrets ?? (() => Effect.die('a Surface that names no Secrets asks for none'))
      },
      sandbox: () => options.sandbox ?? 'host',
      runFiles,
      storage
    })

    const leftovers = fs.readDirectory(surfaceStateRoot(rootDir))

    return { run, slots, stored, leftovers }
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

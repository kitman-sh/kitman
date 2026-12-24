import { afterAll, beforeAll, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as BunServices from '@effect/platform-bun/BunServices'
import { Compression, type Codec, type CompressionError } from '@kitman/core/compression'
import * as Effect from 'effect/Effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { bunPublish, PublishFailed, publishTarballs } from './publish'

/** name@version → the status the fake registry answers with. */
const answers = new Map<string, number>()

const server = Bun.serve({
  development: false,
  port: 0,
  fetch: request => {
    const { pathname } = new URL(request.url)
    const slash = pathname.lastIndexOf('/')
    const name = decodeURIComponent(pathname.slice(1, slash))
    const version = pathname.slice(slash + 1)

    return new Response(null, { status: answers.get(`${name}@${version}`) ?? 404 })
  }
})

const registry = `http://localhost:${server.port}/`

let directory = ''

const tarball = (name: string, version: string) => {
  const root = mkdtempSync(join(directory, 'package-'))
  mkdirSync(join(root, 'package'))
  writeFileSync(join(root, 'package', 'package.json'), JSON.stringify({ name, version }))
  const file = join(directory, `${name.replace('/', '-')}-${version}.tgz`)
  const tar = Bun.spawnSync(['tar', '-czf', file, '-C', root, 'package'])

  if (tar.exitCode !== 0) {
    const signal = tar.exitCode === null ? ` (signal ${tar.signalCode ?? 'unknown'})` : ''

    throw new Error(`tar failed${signal}: ${tar.stderr.toString()}`)
  }

  return file
}

const gzip = (use: (codec: Codec) => Effect.Effect<Uint8Array, CompressionError>) =>
  Effect.runPromise(
    Effect.flatMap(Compression, compression => use(compression.gzip)).pipe(Effect.provide(Compression.layer))
  )

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'npm-publish-'))
})

afterAll(() => {
  void server.stop(true)
  rmSync(directory, { recursive: true, force: true })
})

const run = (tarballs: readonly string[], failing: ReadonlySet<string> = new Set(), answer = 'exited 1') => {
  const published: string[] = []

  const publish = (file: string) =>
    failing.has(file)
      ? Effect.fail(new PublishFailed({ reason: `bun publish ${file} ${answer}` }))
      : Effect.sync(() => void published.push(file))

  return Effect.runPromise(
    publishTarballs({ tarballs, registry, publish }).pipe(
      Effect.as(published),
      Effect.result,
      Effect.provide(BunServices.layer)
    )
  )
}

it('publishes the versions npm does not have yet and skips the ones it already has', async () => {
  const sdk = tarball('@kitman-sh/sdk', '0.10.65')
  const cli = tarball('@kitman-sh/cli', '0.10.65')
  answers.set('@kitman-sh/sdk@0.10.65', 200)

  const result = await run([sdk, cli])

  expect(result._tag).toBe('Success')
  expect(result._tag === 'Success' && result.success).toEqual([cli])
})

it('reads the packed version without tar on PATH', async () => {
  const file = tarball('fixture', '1.2.3')
  answers.set('fixture@1.2.3', 200)
  const path = process.env.PATH

  try {
    process.env.PATH = directory
    expect(await run([file])).toMatchObject({ _tag: 'Success', success: [] })
  } finally {
    process.env.PATH = path
  }
})

it('says why a tarball does not read', async () => {
  const root = mkdtempSync(join(directory, 'package-'))
  mkdirSync(join(root, 'package'))
  writeFileSync(join(root, 'package', 'README.md'), 'no manifest')
  const empty = join(directory, 'empty.tgz')
  expect(Bun.spawnSync(['tar', '-czf', empty, '-C', root, 'package']).exitCode).toBe(0)
  const corrupt = join(directory, 'corrupt.tgz')
  writeFileSync(corrupt, 'not a tarball')

  const manifest = tarball('damaged', '1.0.0')
  const plain = join(directory, 'plain.tgz')
  const tar = await gzip(codec => codec.decompress(readFileSync(manifest)))
  writeFileSync(plain, tar)
  const damaged = join(directory, 'damaged.tgz')
  const entry = tar.subarray(0, 1024)
  const unsound = Uint8Array.from(entry, (byte, index) => (index === 0 ? byte + 1 : byte))
  writeFileSync(damaged, await gzip(codec => codec.compress(Buffer.concat([unsound, tar]))))
  answers.set('damaged@1.0.0', 200)

  for (const [file, reason] of [
    [plain, `${plain}: Could not decompress gzip`],
    [damaged, `${damaged}: a tar header is invalid`],
    [empty, 'missing package/package.json'],
    [corrupt, `${corrupt}: Could not decompress gzip`]
  ] as const) {
    const result = await run([file])

    expect(result._tag).toBe('Failure')
    expect(result._tag === 'Failure' && result.failure.reason).toContain(reason)
    expect(result._tag === 'Failure' && result.failure.reason).not.toContain('Effect.tryPromise')
  }
})

it('fails when a publish fails', async () => {
  const kit = tarball('@kitman-sh/software-engineering', '0.10.66')

  const result = await run([kit], new Set([kit]))

  expect(result._tag).toBe('Failure')
  expect(result._tag === 'Failure' && result.failure.reason).toContain('exited 1')
})

it('skips a version npm accepted but does not show yet, and publishes the rest', async () => {
  const cli = tarball('@kitman-sh/cli', '0.10.68')
  const kit = tarball('@kitman-sh/software-engineering', '0.10.68')

  const result = await run(
    [cli, kit],
    new Set([cli]),
    'exited 1: 409 Conflict\n - Cannot publish over previously staged version "0.10.68".'
  )

  expect(result._tag === 'Success' && result.success).toEqual([kit])
})

it('fails rather than guess when the registry cannot say whether it has the version', async () => {
  const cli = tarball('@kitman-sh/cli', '0.10.67')
  answers.set('@kitman-sh/cli@0.10.67', 500)

  const result = await run([cli])

  expect(result._tag).toBe('Failure')
  expect(result._tag === 'Failure' && result.failure.reason).toContain('500')
})

/** The arguments `bunPublish` passes to `bun` for each tarball, with `bun` itself replaced by `true`. */
const bunPublishArguments = (tarballs: readonly string[]) => {
  const invocations: string[][] = []

  return Effect.runPromise(
    publishTarballs({ tarballs, registry, publish: bunPublish }).pipe(
      Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, spawner =>
        ChildProcessSpawner.make(command => {
          if (ChildProcess.isStandardCommand(command) && command.command === 'bun') {
            invocations.push(command.args.map(String))

            return spawner.spawn(ChildProcess.make('true', []))
          }

          return spawner.spawn(command)
        })
      ),
      Effect.as(invocations),
      Effect.provide(BunServices.layer)
    )
  )
}

it('publishes a prerelease under the next dist-tag and a full release without a tag, so latest stays on it', async () => {
  const candidate = tarball('@kitman-sh/cli', '0.11.0-rc.2')
  const release = tarball('@kitman-sh/sdk', '0.11.0')

  const [candidateArguments = [], releaseArguments] = await bunPublishArguments([candidate, release])

  const tag = candidateArguments.indexOf('--tag')
  expect(candidateArguments[tag + 1]).toBe('next')
  expect(candidateArguments.filter((_, index) => index !== tag && index !== tag + 1)).toEqual([
    'publish',
    '--access',
    'public',
    candidate
  ])
  expect(releaseArguments).toEqual(['publish', '--access', 'public', release])
})

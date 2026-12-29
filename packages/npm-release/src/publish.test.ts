import { afterAll, beforeAll, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { bunPublish, PublishFailed, publishTarballs } from './publish'

/** name@version → the status the fake registry answers with. */
const answers = new Map<string, number>()

const server = Bun.serve({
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
  Bun.spawnSync(['tar', '-czf', file, '-C', root, 'package'])

  return file
}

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

  const invocations = await bunPublishArguments([candidate, release])
  const candidateArguments = invocations.find(args => args.includes(candidate)) ?? []
  const releaseArguments = invocations.find(args => args.includes(release))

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

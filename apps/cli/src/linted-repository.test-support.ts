import { runCommand } from '@kitman/agent-runtime/command'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { checkedWork, defaultBudget, verifications } from './environment-checks.test-support'

/**
 * An origin with the files of this checkout's last commit and a file oxlint refuses as `main`, and a `feature` that changes nothing:
 * its Verification runs the check at the head alone, which takes most of a minute.
 */
const lintedRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const url = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-linted-' })

  const git = (...args: readonly string[]) =>
    runCommand('git', ['-C', url, '-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', ...args])

  const commit = (name: string, content: string) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(`${url}/${name}`, content)
      yield* git('add', name)
      yield* git('commit', '--quiet', '-m', name)
    })

  yield* git('init', '--quiet', '--initial-branch', 'main')
  // Its files without its history, which CI does not fetch.
  yield* runCommand('sh', [
    '-c',
    'git -C "$1" archive HEAD | tar -x -C "$2"',
    'sh',
    `${import.meta.dirname}/../../..`,
    url
  ])
  yield* git('add', '--all', '--force')
  yield* git('commit', '--quiet', '-m', 'Kitman')
  yield* commit('.tool-versions', 'bun 1.5.0\n')
  yield* commit('packages/core/src/planted.ts', 'export const planted = (given: unknown) => given\n')
  yield* git('checkout', '--quiet', '-b', 'feature')
  yield* git('commit', '--quiet', '--allow-empty', '-m', 'nothing')

  return { url, feature: (yield* git('rev-parse', 'HEAD')).trim() }
})

/**
 * Three of its shards at once, which `lint:code` runs with a budget of 6. With the 5 of a default budget it runs two,
 * and more than half of the Environment's processor time stays idle.
 */
const lintCommand = 'GOMAXPROCS=6 bun run lint:code'

/** Lints Kitman's own repository `where`, on what one Verification may use by default. */
export const lintOfKitman = Effect.fnUntraced(function* (where: 'environment' | 'srt') {
  const { verify } = yield* verifications

  const work = {
    ...checkedWork(yield* lintedRepository, [{ name: 'lint', command: lintCommand }]),
    // Another suite on this machine stops the processes of a Work Unit with the id it shares.
    id: `lint-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
  }

  const { failureSummary, evidence } = yield* verify(work, {
    budget: defaultBudget,
    resolveChecks: () => Effect.succeed({ checks: work.checks }),
    ...(where === 'srt' ? { in: 'srt' as const } : undefined)
  })

  const checks = evidence?.head.checks ?? []
  const said = checks.flatMap(({ outputTail }) => outputTail.split('\n'))

  return {
    failureSummary,
    exitCodes: checks.map(({ exitCode }) => exitCode),
    reported: said.flatMap(line => /^(\S+?):\d+:\d+: (?:error|warning) /u.exec(line)?.[1] ?? []),
    failedShards: said.filter(line => line.startsWith('lint:code: ')).length
  }
})

/** What it finds wherever it runs: the planted file alone, so the rest of the repository passes. */
export const onlyThePlantedFile = {
  failureSummary: undefined,
  exitCodes: [1],
  reported: ['packages/core/src/planted.ts'],
  failedShards: 1
}

import { describe, expect, it } from '@effect/vitest'
import type { RepositoryCheck } from '@kitman/core'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from '../db'
import { selectChecks, verificationChecks } from './verifications'

const check = { name: 'unit-tests', command: 'bun test' }

const verification = { id: 'verification-1', repoBindingId: 'repo-1', checksJson: [check] }

const row = (tree: string, status: 'passed' | 'failed') => ({
  ...check,
  id: `evidence-${tree}`,
  treeFingerprint: tree,
  workingDirectory: '',
  readsTarget: false,
  verificationId: 'verification-0',
  status,
  exitCode: status === 'passed' ? 0 : 1,
  outputTail: status === 'passed' ? 'ok' : '(fail) store > saves',
  testsJson: null
})

/** A database that holds these evidence rows, as the query for the head and baseline trees returns them. */
const holding = (rows: readonly ReturnType<typeof row>[]): KitmanDbValue =>
  // Only `select().from().where()` is read, so the rest of the database is left out.
  Object.assign(Object.create(null), {
    select: () => ({ from: () => ({ where: () => Effect.succeed(rows) }) })
  })

const checkedAt = (rows: readonly ReturnType<typeof row>[], baselineTree: string | null = 'base') =>
  Effect.map(verificationChecks(holding(rows), verification, 'head', baselineTree ?? undefined), ([entry]) => ({
    baseline: entry?.baseline,
    preExisting: entry?.preExisting
  }))

describe("a verify Step's check at the baseline tree", () => {
  it.effect('gives the result recorded there, and none when no result is recorded', () =>
    Effect.gen(function* () {
      const failedOnHead = row('head', 'failed')

      expect(yield* checkedAt([failedOnHead, row('base', 'passed')])).toEqual({
        baseline: 'passed',
        preExisting: false
      })
      expect(yield* checkedAt([failedOnHead, row('base', 'failed')])).toEqual({
        baseline: 'failed',
        preExisting: true
      })
      expect(yield* checkedAt([failedOnHead])).toEqual({ baseline: undefined, preExisting: false })
      // An approved check broken alike on both trees stays pre-existing, though its runner ran no test.
      expect(
        yield* checkedAt([failedOnHead, { ...row('base', 'failed'), outputTail: 'Ran 0 tests across 1 file.' }])
      ).toEqual({ baseline: 'failed', preExisting: true })
      expect(yield* checkedAt([failedOnHead, { ...row('base', 'failed'), exitCode: 127 }])).toEqual({
        baseline: 'failed',
        preExisting: false
      })
      expect(yield* checkedAt([failedOnHead, row('base', 'passed')], null)).toEqual({
        baseline: undefined,
        preExisting: false
      })
    })
  )
})

describe('the checks a verify that names none runs (KIT-942)', () => {
  // A repository whose backend tests are a check and whose pre-push set, the frontends' unit tests among them, is its
  // pipeline: the pipeline a Shepherd runs on the ChangeRequest and, when it fails, at the target.
  const integration = { name: 'integration', command: 'bun run test:integration' }
  const prePush = { name: 'pre-push', command: 'bun scripts/checks.ts pre-push', pipeline: true }
  const targetRead = { name: 'migrations', command: 'bun run test:migrations', pipeline: true, readsTarget: true }
  const repository: readonly RepositoryCheck[] = [integration, prePush, targetRead]

  const verified = (request: Parameters<typeof selectChecks>[1]) => {
    const selected = selectChecks(repository, request, {})

    return 'checks' in selected ? selected.checks.map(check => check.name) : selected.refused
  }

  it("runs the pipeline's checks too, so a frontend-only Build runs that frontend's unit tests", () => {
    expect(verified({ suggested: [{ name: 'frontoffice', command: 'bun --cwd frontends/frontoffice test' }] })).toEqual(
      ['integration', 'pre-push', 'migrations']
    )
  })

  it("runs the agent's suggested checks only where the repository has none", () => {
    const suggested = [{ name: 'frontoffice', command: 'bun --cwd frontends/frontoffice test' }]
    const selected = selectChecks([], { suggested }, {})

    expect(selected).toEqual({ checks: [{ ...suggested[0], suggested: true }] })
  })
})

import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from '../db'
import { verificationChecks } from './verifications'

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
      expect(yield* checkedAt([failedOnHead, row('base', 'passed')], null)).toEqual({
        baseline: undefined,
        preExisting: false
      })
    })
  )
})

import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const source = readFileSync(new URL('./RunnerHarnessHolds.vue', import.meta.url), 'utf8')

const panel = readFileSync(new URL('./RunnerPanel.vue', import.meta.url), 'utf8')

const operations = readFileSync(new URL('../composables/use-runner-operations.ts', import.meta.url), 'utf8')

describe('Runner Harness holds', () => {
  test('are shown in each Runner panel, and cleared by whoever may manage the Runner', () => {
    expect(panel).toContain('<RunnerHarnessHolds :runner="runner" :can-clear="canManage" />')
  })

  test('name each held Harness, why, and when the hold ends', () => {
    expect(source).toContain('{{ reasons[hold.reason] }}. {{ heldUntil(hold) }}.')
    expect(source).toContain("hold.quotaResetsAt === undefined ? 'Retried after' : 'Resets at'")
    expect(operations).toContain('.listRunnerHarnessHolds(runnerId.value)')
  })

  test('clear a Harness, and show the server reason a clear failed', () => {
    expect(source).toContain('clearHarnessHold.mutateAsync({ runnerId, harness })')
    expect(source).toContain('{{ clearHarnessHold.error.value.message }}')
    expect(operations).toContain('.clearRunnerHarnessHold(runnerId, harness)')
  })
})

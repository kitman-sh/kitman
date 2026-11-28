import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const source = readFileSync(new URL('./RunnerDefaultHarness.vue', import.meta.url), 'utf8')

const panel = readFileSync(new URL('./RunnerPanel.vue', import.meta.url), 'utf8')

const mutations = readFileSync(new URL('../composables/use-runner-operations.ts', import.meta.url), 'utf8')

describe('Runner default Harness', () => {
  test('is offered in each Runner panel to whoever may manage the Runner', () => {
    expect(panel).toContain('<RunnerDefaultHarness :runner="runner" :can-choose="canManage" />')
  })

  test('shows each Harness by its full name, and the server reason a change failed', () => {
    expect(source).toContain(`:ui="{ content: 'min-w-fit' }"`)
    expect(source).toContain('{{ setDefaultHarness.error.value.message }}')
  })

  test('chooses among the Harnesses the Runner offers, and names what the others lack', () => {
    expect(source).toContain('runner.capabilities.harnesses')
    expect(source).toContain('runner.capabilities.defaultHarness')
    expect(source).toContain('runner.capabilities.harnessUnavailable')
    expect(source).toContain('setDefaultHarness.mutateAsync({ runnerId: props.runner.id, harness })')
    expect(mutations).toContain('.setRunnerDefaultHarness(runnerId, { harness })')
  })
})

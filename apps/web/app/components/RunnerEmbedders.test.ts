import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const source = readFileSync(new URL('./RunnerEmbedders.vue', import.meta.url), 'utf8')

const panel = readFileSync(new URL('./RunnerPanel.vue', import.meta.url), 'utf8')

const operations = readFileSync(new URL('../composables/use-runner-operations.ts', import.meta.url), 'utf8')

describe('Runner embedders', () => {
  test('are rendered in each Runner panel via the runner embedders query', () => {
    expect(panel).toContain('<RunnerEmbedders :runner="runner" />')
    expect(operations).toContain('.listRunnerEmbedders(runnerId.value)')
  })

  test('show each replica’s online state, entry status, reason, and route', () => {
    expect(source).toContain('v-for="replica in replicas"')
    expect(source).toContain("replica.online ? 'Online' : 'Offline'")
    expect(source).toContain("embedder.route.kind === 'runner_host'")
    expect(source).toContain('{{ embedder.status }}')
    expect(source).toContain('v-if="embedder.reason"')
    expect(source).toContain('{{ embedder.reason }}')
  })

  test('say clearly when no replicas are registered or none are online', () => {
    expect(source).toContain('No replicas registered.')
    expect(source).toContain('No replicas are online.')
    expect(source).toContain('No embedders reported.')
  })

  test('never reference API keys or secrets', () => {
    expect(source).not.toContain('apiKey')
    expect(source).not.toContain('apiKeyEnv')
  })
})

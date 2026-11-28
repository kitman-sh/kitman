import migration from '../drizzle/20261013141255_remove_unenforced_sandbox_backends/migration.sql?raw'
import { describe, expect, test } from 'vitest'

describe('unenforced SandboxBackend migration', () => {
  test('drops removed capabilities and backend names from stored Runners without dropping data', () => {
    expect(migration).toContain(`#- '{runs,codemode}' #- '{runs,agentRuntimeKinds}'`)

    for (const path of ['executionBackends', 'sandboxBackends', 'runs,executionBackends', 'runs,sandboxBackends'])
      expect(migration).toContain(`jsonb_set("capabilities_json", '{${path}}'`)

    expect(migration).toContain(`NOT IN ('just-bash', 'secure-exec', 'k8s-agent-sandbox', 'trusted_runner_profile')`)
    expect(migration).toContain(`<> 'codemode'`)
    expect(migration).not.toMatch(/DROP (?:TABLE|COLUMN)/)
  })
})

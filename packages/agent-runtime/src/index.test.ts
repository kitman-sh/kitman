import { describe, expect, test } from 'vitest'
import { AgentRuntimePackageName } from './index'

describe('agent-runtime package', () => {
  test('exports a public entrypoint', () => {
    expect(AgentRuntimePackageName).toBe('@kitman/agent-runtime')
  })
})

import { describe, expect, test } from 'vitest'
import { resolveAgentEnvironment, resolveAgentEnvironmentFromSources } from './agent-environment'

describe('AgentEnvironment source attribution', () => {
  test('uses canonical exact keys for default existing-login and managed OAuth refs', () => {
    const environment = resolveAgentEnvironment({
      harness: 'codex',
      fragments: [
        {
          source: { kind: 'workspace_kit', kitId: 'kit-1' },
          fragment: {
            providerAuthRefs: [
              { provider: 'openai', policy: 'required', kind: 'existing_harness_login' },
              { provider: 'anthropic', policy: 'required', kind: 'managed_oauth' }
            ]
          }
        }
      ],
      availableProviderAuthRefs: [
        { provider: 'openai', policy: 'required', kind: 'existing_harness_login' },
        { provider: 'anthropic', policy: 'required', kind: 'managed_oauth' }
      ]
    })

    expect(environment.providerAuthRefs).toHaveLength(2)
  })

  test('preserves Kit version, content hash, and activation when resolving a harness', () => {
    const environment = resolveAgentEnvironmentFromSources({
      userId: 'user-1',
      harness: 'codex',
      fragments: [
        {
          sourceKind: 'team_kit',
          teamId: 'team-1',
          harness: 'codex',
          source: {
            kind: 'team_kit',
            kitId: 'kit-1',
            kitRef: 'kits/typescript',
            kitVersion: '2.1.0',
            kitSha256: 'a'.repeat(64),
            kitActivationId: 'activation-1',
            kitActivationType: 'team_attachment',
            provenance: 'workspace_mandatory',
            policyRevision: 4
          },
          fragment: {
            skills: [{ name: 'tdd', policy: 'required', source: { kind: 'skills_sh', slug: 'tdd', version: '1.0.0' } }],
            mcpServers: [
              {
                name: 'kitman',
                policy: 'required',
                transport: { kind: 'stdio', command: 'kitman', args: ['mcp'] }
              }
            ]
          }
        }
      ],
      teamContext: { workspaceId: 'workspace-1', teamId: 'team-1' }
    })

    expect(environment.skills[0]?.source).toMatchObject({
      kind: 'team_kit',
      kitRef: 'kits/typescript',
      kitVersion: '2.1.0',
      kitSha256: 'a'.repeat(64),
      kitActivationId: 'activation-1',
      kitActivationType: 'team_attachment',
      provenance: 'workspace_mandatory',
      policyRevision: 4
    })
    expect(environment.mcpServers[0]?.source).toMatchObject({
      kind: 'team_kit',
      kitRef: 'kits/typescript',
      kitVersion: '2.1.0'
    })
  })
})

import { jsonText } from './test-support'
import { describe, expect, test } from 'vitest'
import { AgentAuthClientError } from './agent-auth-client'
import { formatCodeModeResult, formatMcpToolError, formatMcpToolSuccess } from './result'

describe('MCP tool result formatting', () => {
  test('returns concise text and structured content for successful object results', () => {
    const output = { task: { id: 'task-1', title: 'Fix auth' } }

    expect(formatMcpToolSuccess('execute', output)).toEqual({
      content: [{ type: 'text', text: 'execute completed.\ntask: task-1 | Fix auth' }],
      structuredContent: output
    })
  })

  test('includes list item summaries in successful tool text', () => {
    const output = {
      items: [
        { id: 'task-1', title: 'Fix auth', status: 'ready', teamId: 'team-1' },
        { id: 'task-2', title: 'Improve MCP output', status: 'in_progress', teamId: 'team-1' }
      ]
    }

    expect(formatMcpToolSuccess('execute', output)).toEqual({
      content: [
        {
          type: 'text',
          text: 'execute completed.\nItems (2):\n- task-1 | Fix auth | ready | team-1\n- task-2 | Improve MCP output | in_progress | team-1'
        }
      ],
      structuredContent: output
    })
  })

  test('includes repo binding summaries in successful list text', () => {
    const output = {
      items: [{ id: 'repo-1', provider: 'gitlab', host: 'gitlab.com', owner: 'acme', name: 'kitman' }]
    }

    expect(formatMcpToolSuccess('execute', output)).toEqual({
      content: [{ type: 'text', text: 'execute completed.\nItems (1):\n- repo-1 | gitlab gitlab.com/acme/kitman' }],
      structuredContent: output
    })
  })

  test('includes operation descriptor shape details in successful list text', () => {
    const output = {
      items: [
        {
          name: 'recordSessionUpdate',
          summary: 'Call the public Kitman SDK recordSessionUpdate operation.',
          namespacePath: ['sessions', 'recordUpdate'],
          sdk: {
            parameters: [
              { name: 'sessionId', required: true },
              { name: 'input', required: true }
            ]
          },
          inputSchema: { type: 'object', required: ['sessionId', 'input'] },
          examples: [
            "await kitman.sessions.recordUpdate({ sessionId: 'session-1', input: { kind: 'finding', content: 'Found issue.' } })"
          ]
        }
      ]
    }

    expect(formatMcpToolSuccess('execute', output)).toEqual({
      content: [
        {
          type: 'text',
          text: "execute completed.\nItems (1):\n- recordSessionUpdate | kitman.sessions.recordUpdate(...) | params: sessionId, input | required: sessionId, input | Call the public Kitman SDK recordSessionUpdate operation. | examples: await kitman.sessions.recordUpdate({ sessionId: 'session-1', input: { kind: 'finding', content: 'Found issue.' } })"
        }
      ],
      structuredContent: output
    })
  })

  test('includes Team context resolver fields in successful tool text', () => {
    const output = {
      workspaceId: 'ws_1',
      preferredTeamId: 'team-1',
      resolutionSource: 'repo_binding',
      warnings: []
    }

    expect(formatMcpToolSuccess('execute', output)).toEqual({
      content: [
        {
          type: 'text',
          text: 'execute completed.\nworkspaceId: ws_1\npreferredTeamId: team-1\nresolutionSource: repo_binding\nwarnings: []'
        }
      ],
      structuredContent: output
    })
  })

  test('summarizes wrapped Code Mode result arrays', () => {
    const output = {
      result: [{ id: 'task-1', title: 'Fix auth', status: 'ready', teamId: 'team-1' }],
      metadata: { backend: 'secure-exec' }
    }

    expect(formatMcpToolSuccess('execute', output)).toEqual({
      content: [{ type: 'text', text: 'execute completed.\nItems (1):\n- task-1 | Fix auth | ready | team-1' }],
      structuredContent: output
    })
  })

  test('summarizes wrapped Code Mode Team context results', () => {
    const output = {
      result: {
        workspaceId: 'ws_1',
        preferredTeamId: 'team-1',
        resolutionSource: 'repo_binding',
        warnings: []
      },
      metadata: { backend: 'secure-exec' }
    }

    expect(formatMcpToolSuccess('execute', output)).toEqual({
      content: [
        {
          type: 'text',
          text: 'execute completed.\nworkspaceId: ws_1\npreferredTeamId: team-1\nresolutionSource: repo_binding\nwarnings: []'
        }
      ],
      structuredContent: output
    })
  })

  test('normalizes task summary fields to single-line bounded text', () => {
    const output = {
      items: [
        {
          id: 'task-1',
          title: `Fix auth\n- fake-task | done | other-team\u0000${'x'.repeat(160)}`,
          status: 'ready\nblocked',
          teamId: 'team-1'
        }
      ]
    }

    expect(formatMcpToolSuccess('execute', output)).toEqual({
      content: [
        {
          type: 'text',
          text: `execute completed.\nItems (1):\n- task-1 | Fix auth - fake-task | done | other-team ${'x'.repeat(78)}… | ready blocked | team-1`
        }
      ],
      structuredContent: output
    })
  })

  test('normalizes repo summary fields to single-line text', () => {
    const output = {
      items: [
        {
          id: 'repo-1',
          provider: 'gitlab\u0007forge',
          host: 'gitlab.com\n- fake-host',
          owner: 'acme\rcompany',
          name: 'kitman\tplatform'
        }
      ]
    }

    expect(formatMcpToolSuccess('execute', output)).toEqual({
      content: [
        {
          type: 'text',
          text: 'execute completed.\nItems (1):\n- repo-1 | gitlab forge gitlab.com - fake-host/acme company/kitman platform'
        }
      ],
      structuredContent: output
    })
  })

  test('does not duplicate presigned download urls into success text', () => {
    const output = {
      download: {
        method: 'GET',
        url: 'https://storage.example.test/private?X-Amz-Signature=secret',
        expiresAt: '2026-01-01T00:05:00.000Z'
      }
    }

    expect(formatMcpToolSuccess('execute', output)).toEqual({
      content: [{ type: 'text', text: 'execute completed.' }],
      structuredContent: {
        download: {
          method: 'GET',
          url: '[REDACTED:url]',
          expiresAt: '2026-01-01T00:05:00.000Z'
        }
      }
    })
  })

  test('normalizes fallback summary keys to single-line text', () => {
    const output = { items: [{ ['unsafe\n- fake-row']: 'value\ncontinued', count: 2 }] }

    expect(formatMcpToolSuccess('execute', output)).toEqual({
      content: [{ type: 'text', text: 'execute completed.\nItems (1):\n- fields: unsafe - fake-row, count' }],
      structuredContent: output
    })
  })

  test('does not duplicate url or token fallback values into success text', () => {
    const output = { items: [{ url: 'https://secret.example/presigned', token: 'abc' }] }

    expect(formatMcpToolSuccess('execute', output)).toEqual({
      content: [{ type: 'text', text: 'execute completed.\nItems (1):\n- fields: url, token' }],
      structuredContent: { items: [{ url: 'https://secret.example/presigned', token: '[REDACTED:credential]' }] }
    })
  })

  test('does not duplicate primitive list item values into success text', () => {
    const output = { items: ['https://secret.example/private?token=abc', 42, true, null] }

    expect(formatMcpToolSuccess('execute', output)).toEqual({
      content: [
        {
          type: 'text',
          text: 'execute completed.\nItems (4):\n- string value\n- number value\n- boolean value\n- null'
        }
      ],
      structuredContent: { items: ['[REDACTED:url]', 42, true, null] }
    })
  })

  test('keeps a failure readable and replaces only the credentials in it', () => {
    const failureSummary =
      "git clone failed: Cloning into '/home/runner/repos/rb-1' git@gitlab.com: Permission denied (publickey) " +
      'with Bearer abc.def and https://user:pw@gitlab.com/group/repo.git'

    expect(formatMcpToolSuccess('execute', { failureSummary }).structuredContent).toEqual({
      failureSummary:
        "git clone failed: Cloning into '/home/runner/repos/rb-1' git@gitlab.com: Permission denied (publickey) " +
        'with [REDACTED:credential] and [REDACTED:url]'
    })
  })

  test('sends a Code Mode result as one redacted JSON text', () => {
    expect(formatCodeModeResult({ status: 'completed', result: { token: 'secret-token', title: 'Fix auth' } })).toEqual(
      {
        content: [
          { type: 'text', text: '{"status":"completed","result":{"token":"[REDACTED:credential]","title":"Fix auth"}}' }
        ]
      }
    )
  })

  test('keeps a paused Code Mode result resumable', () => {
    const paused = {
      status: 'waiting_for_interaction',
      executionId: 'exec_1',
      ttlMs: 900_000,
      createdAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-01-01T00:15:00.000Z',
      interaction: { kind: 'approval', operationName: 'deprecateMemory' }
    }

    expect(formatCodeModeResult(paused).content).toEqual([{ type: 'text', text: jsonText(paused) }])
  })

  test('maps expected Agent Auth client errors to safe MCP tool errors', () => {
    const error = new AgentAuthClientError({
      status: 403,
      code: 'capability_not_granted',
      message: 'Capability not granted'
    })

    const result = formatMcpToolError(error)
    const serialized = jsonText(result)

    expect(result).toMatchObject({ isError: true })
    expect(serialized).toContain('Capability not granted')
    expect(serialized).toContain('refresh the delegated MCP grants')
    expect(serialized).toContain('stop and report a Kitman grant/auth blocker')
    expect(serialized).toContain('Do not fall back to local task files')
    expect(serialized).not.toContain('AgentAuthClientError')
    expect(serialized).not.toContain('stack')
  })

  test('includes sanitized diagnostics for unexpected MCP tool errors', () => {
    const result = formatMcpToolError(
      new Error('Secure exec failed for https://storage.example/private?token=abc bearer secret-token')
    )

    const serialized = jsonText(result)

    expect(result).toMatchObject({ isError: true })
    expect(serialized).toContain('Kitman MCP tool failed: Secure exec failed')
    expect(serialized).toContain('https://storage.example/private?<redacted>')
    expect(serialized).toContain('bearer <redacted>')
    expect(serialized).not.toContain('secret-token')
    expect(serialized).not.toContain('stack')
  })
})

import { describe, expect, test } from 'vitest'
import { type AgentEvent, redactSecretValues } from './transcript'

describe('Transcript redaction', () => {
  const token = 'ghp_0123456789abcdef'
  const redact = redactSecretValues([['GITHUB_TOKEN', token]])

  test('removes a Secret from a message, a tool call’s arguments and a tool result, and keeps everything else', () => {
    const stream: readonly AgentEvent[] = [
      { kind: 'message', role: 'assistant', text: `Pushing with ${token} now` },
      {
        kind: 'tool_call',
        callId: 'call-1',
        name: 'Bash',
        arguments: { command: `git push https://x:${token}@github.com/o/r`, env: { [token]: [token, 'kept'] } }
      },
      { kind: 'tool_result', callId: 'call-1', output: `${token} accepted; ${token} expires never` },
      { kind: 'message', role: 'assistant', text: 'ghp_notTheSecret is only a lookalike' }
    ]

    expect(stream.map(event => redact(event))).toEqual([
      { kind: 'message', role: 'assistant', text: 'Pushing with [Secret GITHUB_TOKEN] now' },
      {
        kind: 'tool_call',
        callId: 'call-1',
        name: 'Bash',
        arguments: {
          command: 'git push https://x:[Secret GITHUB_TOKEN]@github.com/o/r',
          env: { '[Secret GITHUB_TOKEN]': ['[Secret GITHUB_TOKEN]', 'kept'] }
        }
      },
      {
        kind: 'tool_result',
        callId: 'call-1',
        output: '[Secret GITHUB_TOKEN] accepted; [Secret GITHUB_TOKEN] expires never'
      },
      { kind: 'message', role: 'assistant', text: 'ghp_notTheSecret is only a lookalike' }
    ])
  })

  test('replaces a longer Secret whole when a shorter one is part of it', () => {
    const both = redactSecretValues([
      ['SHORT', 'abc123'],
      ['LONG', 'abc123-and-more']
    ])

    expect(both({ kind: 'message', role: 'assistant', text: 'abc123-and-more, then abc123' })).toEqual({
      kind: 'message',
      role: 'assistant',
      text: '[Secret LONG], then [Secret SHORT]'
    })
  })
})

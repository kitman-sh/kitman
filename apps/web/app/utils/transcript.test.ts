import type { AgentEvent, TranscriptEntry } from '@kitman/core'
import { LiveEventTypes } from '@kitman/core/browser'
import { describe, expect, test } from 'vitest'
import { BrowserRequestError } from './browser-request'
import {
  emptyTranscript,
  jumpedToLatest,
  liveFetchAfter,
  scrolled,
  transcriptRefusal,
  transcriptRows,
  withEntries
} from './transcript'

const entry = (
  sequence: number,
  event: AgentEvent = { kind: 'message', role: 'assistant', text: `said ${sequence}` }
) =>
  ({
    stepAttemptId: 'attempt-1',
    sequence,
    event,
    createdAt: new Date(Date.UTC(2026, 9, 25, 14, 21, sequence)).toISOString()
  }) satisfies TranscriptEntry

const sequences = (model: { readonly entries: readonly TranscriptEntry[] }) => model.entries.map(held => held.sequence)

const appended = (data: { readonly runId: string; readonly stepAttemptId: string; readonly sequence: number }) => ({
  type: LiveEventTypes.RunTranscriptAppended,
  data: { kind: 'run', operation: 'created', workspaceId: 'workspace-1', ...data }
})

const shown = { runId: 'run-1', stepAttemptId: 'attempt-1' }

describe('merging paged and live Transcript entries', () => {
  test('an entry that arrives from an older page and from a live fetch appears once', () => {
    const live = withEntries(emptyTranscript, [entry(4), entry(5), entry(6)])
    const paged = withEntries(live, [entry(2), entry(3), entry(4)])

    expect(sequences(paged)).toEqual([2, 3, 4, 5, 6])
    expect(sequences(withEntries(paged, [entry(6), entry(7)]))).toEqual([2, 3, 4, 5, 6, 7])
  })

  test('an entry that arrives out of order takes its sequence position', () => {
    const model = withEntries(withEntries(emptyTranscript, [entry(1), entry(2), entry(5)]), [entry(4), entry(3)])

    expect(sequences(model)).toEqual([1, 2, 3, 4, 5])
  })

  test('a live event fetches after the newest entry held, and fetches nothing when its sequence is already held', () => {
    const model = withEntries(emptyTranscript, [entry(1), entry(2), entry(3)])

    expect(liveFetchAfter(model, appended({ ...shown, sequence: 5 }), shown)).toBe(3)
    expect(liveFetchAfter(model, appended({ ...shown, sequence: 3 }), shown)).toBeUndefined()
    expect(liveFetchAfter(model, appended({ ...shown, sequence: 2 }), shown)).toBeUndefined()
    expect(liveFetchAfter(emptyTranscript, appended({ ...shown, sequence: 1 }), shown)).toBe(0)
  })

  test('a live event for another attempt or Run, or of another kind, fetches nothing', () => {
    const model = withEntries(emptyTranscript, [entry(1)])

    expect(
      liveFetchAfter(model, appended({ runId: 'run-1', stepAttemptId: 'attempt-2', sequence: 9 }), shown)
    ).toBeUndefined()
    expect(
      liveFetchAfter(model, appended({ runId: 'run-2', stepAttemptId: 'attempt-1', sequence: 9 }), shown)
    ).toBeUndefined()
    expect(
      liveFetchAfter(model, { ...appended({ ...shown, sequence: 9 }), type: LiveEventTypes.RunStepChanged }, shown)
    ).toBeUndefined()
  })

  test('following stops when the person scrolls away from the newest entry and resumes on Jump to latest', () => {
    const model = withEntries(emptyTranscript, [entry(1), entry(2)])

    expect(model.following).toBe(true)

    const away = scrolled(model, false)

    expect(away.following).toBe(false)
    expect(withEntries(away, [entry(3)]).following).toBe(false)
    expect(jumpedToLatest(away).following).toBe(true)
    expect(scrolled(away, true).following).toBe(true)
  })
})

describe('folding Transcript entries into rows', () => {
  test('a tool call folds its result inside it, and a result without its call held stands alone', () => {
    const rows = transcriptRows([
      entry(1, {
        kind: 'tool_call',
        callId: 'call-1',
        name: 'Bash',
        arguments: { command: 'bun test webhook-intake' }
      }),
      entry(2, { kind: 'message', role: 'assistant', text: 'Waiting on the tests' }),
      entry(3, { kind: 'tool_result', callId: 'call-1', output: '14 passed', isError: false }),
      entry(4, { kind: 'tool_result', callId: 'call-0', output: 'exit 1', isError: true })
    ])

    expect(rows).toEqual([
      {
        kind: 'tool',
        key: 1,
        at: entry(1).createdAt,
        name: 'Bash',
        summary: 'bun test webhook-intake',
        detail: '{\n  "command": "bun test webhook-intake"\n}',
        result: { output: '14 passed', isError: false }
      },
      { kind: 'message', key: 2, at: entry(2).createdAt, role: 'assistant', text: 'Waiting on the tests' },
      { kind: 'output', key: 4, at: entry(4).createdAt, output: 'exit 1', isError: true }
    ])
  })

  test('a request the proxy refused for carrying a Secret reference stands as its own row', () => {
    const refused = {
      kind: 'secret_refused',
      reference: 'secret://team/GITHUB_TOKEN',
      host: 'evil.example.com',
      reason: 'The Secret may be sent only to api.github.com.'
    } as const

    expect(transcriptRows([entry(1, refused)])).toEqual([
      {
        kind: 'secret_refused',
        key: 1,
        at: entry(1).createdAt,
        reference: refused.reference,
        host: refused.host,
        reason: refused.reason
      }
    ])
  })

  test('a command its Environment had no memory for is named with the memory that had', () => {
    expect(transcriptRows([entry(1, { kind: 'command_out_of_memory', command: 'node tsc', memoryMib: 8192 })])).toEqual(
      [
        {
          kind: 'command_out_of_memory',
          key: 1,
          at: entry(1).createdAt,
          text: 'The Environment ran out of its 8 GiB of memory, which ended a command of the agent: node tsc'
        }
      ]
    )
  })

  test('a host the network refused says who can allow it', () => {
    expect(
      transcriptRows([entry(1, { kind: 'network_host_refused', host: 'example.com', reason: 'blocked_by_team' })])
    ).toEqual([
      {
        kind: 'network_host_refused',
        key: 1,
        at: entry(1).createdAt,
        text: "Kitman refused the connection to example.com: the Team blocks it. A person can lift the block in the Team's settings."
      }
    ])
  })

  test('web search blocked for a Harness without any says so, with the level that blocks it', () => {
    expect(transcriptRows([entry(1, { kind: 'no_web_search', harness: 'pi', level: 'team' })])).toEqual([
      {
        kind: 'no_web_search',
        key: 1,
        at: entry(1).createdAt,
        text: 'Web search is blocked by the Team; pi has none of its own to switch off'
      }
    ])
  })

  test('private hosts that a sandbox ignores are named, with the sandbox', () => {
    expect(
      transcriptRows([
        entry(1, { kind: 'private_hosts_ignored', sandbox: 'srt', hosts: ['db.internal', '10.0.0.4:5432'] })
      ])
    ).toEqual([
      {
        kind: 'private_hosts_ignored',
        key: 1,
        at: entry(1).createdAt,
        text: 'srt ignores the private hosts in kitman.config.ts, which only the vm sandbox reaches: db.internal, 10.0.0.4:5432'
      }
    ])
  })

  test('an open network that a sandbox does not give is said, with what the agents reach instead', () => {
    expect(transcriptRows([entry(1, { kind: 'open_network_ignored', sandbox: 'vm' })])).toEqual([
      {
        kind: 'open_network_ignored',
        key: 1,
        at: entry(1).createdAt,
        text: 'vm opens no Agent its network: this Run’s agents reach the default hosts and those a repository, Team or Workspace allows'
      }
    ])
  })

  test('a login that was found is said, with what its owner does about it', () => {
    expect(transcriptRows([entry(1, { kind: 'login_removed' })])).toEqual([
      {
        kind: 'login_removed',
        key: 1,
        at: entry(1).createdAt,
        text: expect.stringMatching(/subscription login.*Revoke that login/u)
      }
    ])
  })

  test('what the Harness said of the error that stopped it stands as its own row', () => {
    const text = "Its session's last error: INTERNAL: 503"

    expect(transcriptRows([entry(1, { kind: 'harness_error', text })])).toEqual([
      { kind: 'harness_error', key: 1, at: entry(1).createdAt, text }
    ])
  })

  test('a tool call still running has no result', () => {
    const [row] = transcriptRows([
      entry(1, { kind: 'tool_call', callId: 'call-1', name: 'Read', arguments: { path: 'a.ts' } })
    ])

    expect(row).toMatchObject({ kind: 'tool', name: 'Read', summary: 'a.ts' })
    expect(row).not.toHaveProperty('result')
  })

  test('a Question folds in the answer that follows it, and a steer lands where it was recorded', () => {
    expect(
      transcriptRows([
        entry(1, { kind: 'question', text: 'Per delivery or per endpoint?' }),
        entry(2, { kind: 'steer', messageId: 'message-1', text: 'Keep the public API unchanged' }),
        entry(3, { kind: 'answer', text: 'Per delivery' }),
        entry(4, { kind: 'answer', text: 'An answer whose Question is on an older page' }),
        entry(5, { kind: 'file', path: 'packages/db/src/schema/deliveries.ts', change: 'changed' }),
        entry(6, { kind: 'lifecycle', state: 'finished' })
      ])
    ).toEqual([
      {
        kind: 'question',
        key: 1,
        at: entry(1).createdAt,
        text: 'Per delivery or per endpoint?',
        answer: 'Per delivery'
      },
      { kind: 'steer', key: 2, at: entry(2).createdAt, text: 'Keep the public API unchanged' },
      { kind: 'answer', key: 4, at: entry(4).createdAt, text: 'An answer whose Question is on an older page' },
      { kind: 'file', key: 5, at: entry(5).createdAt, path: 'packages/db/src/schema/deliveries.ts', change: 'changed' },
      { kind: 'lifecycle', key: 6, at: entry(6).createdAt, label: 'Session finished' }
    ])
  })

  test('a refused read says the person sees the progress but not the Transcript, and names the repository', () => {
    const refused = new BrowserRequestError('readTranscript', 'forbidden', { status: 403 })

    expect(transcriptRefusal(refused, 'kitman/platform')).toBe(
      'You can see this Run’s progress but not its Transcript, because you can’t read the repository kitman/platform.'
    )
    expect(transcriptRefusal(refused, undefined)).toBe(
      'You can see this Run’s progress but not its Transcript, because you can’t read its repository.'
    )
    expect(transcriptRefusal(new BrowserRequestError('readTranscript', 'network'), 'kitman/platform')).toBeUndefined()
    expect(transcriptRefusal(null, 'kitman/platform')).toBeUndefined()
  })
})

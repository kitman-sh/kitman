import { describe, expect, it } from 'vitest'
import { buildClassificationInput, estimateClassificationTokens, splitPatchHunks } from './classification-input'
import type { ClassifierModelInput } from './classifier'
import { redactSecretValues } from './transcript'

describe('buildClassificationInput', () => {
  it('orders sources canonically and sorts paths and diff stat deterministically', () => {
    const inputsA: readonly ClassifierModelInput[] = [
      'work.diff.stat',
      'work.paths',
      'plan.ticket',
      'task.description',
      'task.title'
    ]

    const inputsB: readonly ClassifierModelInput[] = [
      'task.title',
      'task.description',
      'plan.ticket',
      'work.paths',
      'work.diff.stat'
    ]

    const sourcesA = {
      taskTitle: 'Refactor auth middleware',
      taskDescription: 'Tighten session checks.',
      planTicket: 'Ticket: T-1\nPromise: Only authenticated callers pass.',
      workPaths: ['packages/z.ts', 'apps/api/a.ts', 'apps/api/a.ts', 'apps/web/b.vue'],
      diffStat: [
        { path: 'packages/z.ts', added: 5, removed: 2 },
        { path: 'apps/api/a.ts', added: 10, removed: null }
      ]
    }

    const sourcesB = {
      ...sourcesA,
      workPaths: ['apps/web/b.vue', 'apps/api/a.ts', 'packages/z.ts'],
      diffStat: [
        { path: 'apps/api/a.ts', added: 10, removed: null },
        { path: 'packages/z.ts', added: 5, removed: 2 }
      ]
    }

    const first = buildClassificationInput({
      inputs: inputsA,
      sources: sourcesA,
      candidateWindows: [{ harness: 'claude', model: 'haiku', contextWindow: 10_000 }]
    })

    const second = buildClassificationInput({
      inputs: inputsB,
      sources: sourcesB,
      candidateWindows: [{ harness: 'claude', model: 'haiku', contextWindow: 10_000 }]
    })

    expect(first.promptText).toBe(second.promptText)
    expect(first.excerpt).toBe('none')
    expect(first.promptText).toBe(
      [
        '## Task Title\nRefactor auth middleware',
        '## Task Description\nTighten session checks.',
        '## Plan Ticket\nTicket: T-1\nPromise: Only authenticated callers pass.',
        '## Work Paths\n- apps/api/a.ts\n- apps/web/b.vue\n- packages/z.ts',
        '## Diff Stat\n- apps/api/a.ts (+10 / -?)\n- packages/z.ts (+5 / -2)'
      ].join('\n\n')
    )
  })

  it('redacts planted secrets in task description, plan ticket, diff stat, and multi-line diff hunks', () => {
    const githubToken = 'ghp_1234567890abcdefghijKLMNOPQRSTUV'
    const customSecret = 'super-custom-run-secret-value-9988'

    const privateKey = ['-----BEGIN RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEA', '-----END RSA PRIVATE KEY-----'].join(
      '\n'
    )

    const built = buildClassificationInput({
      inputs: ['task.title', 'task.description', 'plan.ticket', 'work.diff.stat', 'work.diff.excerpt'],
      sources: {
        taskTitle: 'Fix deploy token handling',
        taskDescription: `Use token ${githubToken} and ${customSecret}`,
        planTicket: 'Promise: stop leaking password=VerySecretValue123',
        diffStat: [{ path: 'src/config.ts', added: 4, removed: 1 }],
        diffFiles: [
          {
            path: 'src/config.ts',
            patch: [
              '@@ -1,2 +1,4 @@',
              '-const old = "ok"',
              `+const token = "${githubToken}"`,
              `+const custom = "${customSecret}"`,
              `+const key = \`${privateKey}\``
            ].join('\n')
          }
        ]
      },
      candidateWindows: [{ harness: 'claude', model: 'haiku', contextWindow: 10_000 }],
      redact: redactSecretValues([['RUN_SECRET', customSecret]])
    })

    expect(built.excerpt).toBe('included')
    expect(built.promptText).not.toContain(githubToken)
    expect(built.promptText).not.toContain(customSecret)
    expect(built.promptText).not.toContain('VerySecretValue123')
    expect(built.promptText).not.toContain('MIIEowIBAAKCAQEA')
    expect(built.promptText).toContain('[REDACTED:credential]')
    expect(built.promptText).toContain('[REDACTED:secret]')
  })

  it('keeps whole hunks within the smallest known context window minus max output tokens', () => {
    const hunkA1 = '@@ -1,2 +1,2 @@\n-alpha\n+alpha-updated'
    const hunkA2 = '@@ -20,2 +20,2 @@\n-beta\n+beta-updated'
    const hunkB1 = `@@ -1,2 +1,2 @@\n-old\n+${'x'.repeat(200)}`

    const baseText = '## Task Title\nBudget test'
    const prefix = '\n\n## Diff Excerpt\n'
    const withHunkA1 = `${baseText}${prefix}### a.ts\n${hunkA1}`
    const withHunkA1AndA2 = `${withHunkA1}\n${hunkA2}`
    const withAll = `${withHunkA1AndA2}\n\n### b.ts\n${hunkB1}`

    const tokensA1 = estimateClassificationTokens(withHunkA1)
    const tokensA1A2 = estimateClassificationTokens(withHunkA1AndA2)
    const tokensAll = estimateClassificationTokens(withAll)

    expect(tokensA1).toBeLessThan(tokensA1A2)
    expect(tokensA1A2).toBeLessThan(tokensAll)

    const maxOutputTokens = 20
    const targetWindow = tokensA1A2 + maxOutputTokens

    const built = buildClassificationInput({
      inputs: ['task.title', 'work.diff.excerpt'],
      sources: {
        taskTitle: 'Budget test',
        diffFiles: [
          { path: 'b.ts', patch: hunkB1 },
          { path: 'a.ts', patch: `${hunkA1}\n${hunkA2}` }
        ]
      },
      candidateWindows: [
        { harness: 'claude', model: 'sonnet', contextWindow: 200_000, maxOutputTokens: 1_000 },
        { harness: 'pi', model: 'small', contextWindow: targetWindow, maxOutputTokens }
      ]
    })

    expect(built.excerpt).toBe('included')
    expect(built.budget.contextWindow).toBe(targetWindow)
    expect(built.budget.maxOutputTokens).toBe(maxOutputTokens)
    expect(built.promptText).toBe(withHunkA1AndA2)
    expect(built.promptText).not.toContain('### b.ts')
    expect(estimateClassificationTokens(built.promptText)).toBeLessThanOrEqual(targetWindow - maxOutputTokens)
  })

  it('omits the excerpt and reports left_out when no candidate context window is known or no hunk fits', () => {
    const noWindow = buildClassificationInput({
      inputs: ['task.title', 'work.diff.excerpt'],
      sources: {
        taskTitle: 'No window',
        diffFiles: [{ path: 'a.ts', patch: '@@ -1 +1 @@\n-a\n+b' }]
      },
      candidateWindows: [{ harness: 'pi', model: 'unknown' }]
    })

    expect(noWindow.excerpt).toBe('left_out')
    expect(noWindow.budget.contextWindow).toBeUndefined()
    expect(noWindow.budget.excerptBudgetTokens).toBeUndefined()
    expect(noWindow.promptText).toBe('## Task Title\nNo window')

    const tooSmall = buildClassificationInput({
      inputs: ['task.title', 'work.diff.excerpt'],
      sources: {
        taskTitle: 'Tiny window',
        diffFiles: [{ path: 'a.ts', patch: `@@ -1 +1 @@\n+${'z'.repeat(200)}` }]
      },
      candidateWindows: [{ harness: 'pi', model: 'tiny', contextWindow: 10 }]
    })

    expect(tooSmall.excerpt).toBe('left_out')
    expect(tooSmall.budget.excerptTokens).toBe(0)
    expect(tooSmall.promptText).toBe('## Task Title\nTiny window')
  })

  it('handles renamed files, binary files, and CRLF patches cleanly in splitPatchHunks', () => {
    expect(splitPatchHunks('Binary files a/img.png and b/img.png differ')).toEqual([])
    expect(splitPatchHunks('diff --git a/a.ts b/a.ts\r\n@@ -1 +1 @@\r\n-a\r\n+b\r\n@@ -5 +5 @@\r\n-c\r\n+d')).toEqual([
      '@@ -1 +1 @@\n-a\n+b',
      '@@ -5 +5 @@\n-c\n+d'
    ])

    const built = buildClassificationInput({
      inputs: ['work.diff.excerpt'],
      sources: {
        diffFiles: [
          { path: 'logo.png', isBinary: true, patch: 'Binary files differ' },
          { path: 'src/new.ts', previousPath: 'src/old.ts', patch: '@@ -1 +1 @@\n-old\n+new' }
        ]
      },
      candidateWindows: [{ harness: 'claude', model: 'haiku', contextWindow: 1_000 }]
    })

    expect(built.excerpt).toBe('included')
    expect(built.promptText).toBe('## Diff Excerpt\n### src/old.ts -> src/new.ts\n@@ -1 +1 @@\n-old\n+new')
  })

  it('renders canonical ## Examples section and leaves output unchanged when examples are empty', () => {
    const withoutExamples = buildClassificationInput({
      inputs: ['task.title'],
      sources: { taskTitle: 'Fix login' },
      candidateWindows: [{ harness: 'claude', model: 'haiku', contextWindow: 1_000 }]
    })

    const withEmptyExamples = buildClassificationInput({
      inputs: ['task.title'],
      sources: { taskTitle: 'Fix login', examples: [] },
      candidateWindows: [{ harness: 'claude', model: 'haiku', contextWindow: 1_000 }]
    })

    expect(withEmptyExamples.promptText).toBe(withoutExamples.promptText)

    const withExamples = buildClassificationInput({
      inputs: ['task.title'],
      sources: {
        taskTitle: 'Fix login',
        examples: [
          { taskId: 't-2', title: 'Auth   middleware\nfix', tags: ['security', 'backend'] },
          { taskId: 't-1', title: 'Button token=ghp_1234567890abcdefghijKLMNOPQRSTUV', tags: ['frontend'] }
        ]
      },
      candidateWindows: [{ harness: 'claude', model: 'haiku', contextWindow: 1_000 }]
    })

    expect(withExamples.promptText).toContain(
      '## Examples\n- [t-2] Auth middleware fix => backend, security\n- [t-1] Button'
    )
    expect(withExamples.promptText).not.toContain('ghp_1234567890abcdefghijKLMNOPQRSTUV')
    expect(withExamples.promptText.indexOf('[t-2]')).toBeLessThan(withExamples.promptText.indexOf('[t-1]'))

    const multiLineSecret = 'line-one   with-spaces\nline-two-secret-value'

    const withMultiLineSecret = buildClassificationInput({
      inputs: ['task.title'],
      sources: {
        taskTitle: 'Fix secret leak',
        examples: [{ taskId: 't-3', title: `Leak ${multiLineSecret} in title`, tags: ['security'] }]
      },
      candidateWindows: [{ harness: 'claude', model: 'haiku', contextWindow: 1_000 }],
      redact: redactSecretValues([['MULTILINE_SECRET', multiLineSecret]])
    })

    expect(withMultiLineSecret.promptText).not.toContain('line-one')
    expect(withMultiLineSecret.promptText).not.toContain('line-two-secret-value')
    expect(withMultiLineSecret.promptText).toContain('[Secret MULTILINE_SECRET]')
  })
})

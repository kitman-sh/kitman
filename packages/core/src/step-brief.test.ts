import { describe, expect, it } from 'vitest'
import { runFileReferences } from './run-file'
import {
  BriefAnswerPromptCap,
  extractStepBriefContextMarkdown,
  programStepContext,
  programStepInstruction,
  renderStepBriefPrompt,
  validateAgentOutput
} from './step-brief'

describe('programStepContext', () => {
  it('is empty when there is nothing to say', () => {
    expect(programStepContext({ runArtifacts: [], earlierArtifacts: [], handoff: [] })).toBeUndefined()
  })

  it('carries the Run’s artifacts, earlier Runs’ artifacts and the handoff from earlier attempts', () => {
    const context = programStepContext({
      runArtifacts: [{ title: 'Spec', kind: 'plan', text: 'Add SSO.' }],
      earlierArtifacts: [{ title: 'Old findings', kind: 'findings', text: 'Tokens leak.' }],
      handoff: [{ attempt: 1, kind: 'progress', content: 'Parser done.' }]
    })

    expect(context).toContain('## This Run\n\n### Spec (plan)\n\nAdd SSO.')
    expect(context).toContain('## From earlier Runs\n\n### Old findings (findings)\n\nTokens leak.')
    expect(context).toContain('- Attempt 1, progress: Parser done.')
  })

  it('keeps only the newest artifact of each kind in the Run', () => {
    const rounds = [1, 2, 3, 4].map(round => ({
      title: `Round ${round}`,
      kind: 'review-findings',
      text: `Findings ${round}.`
    }))

    const context = programStepContext({
      runArtifacts: [{ title: 'Spec', kind: 'plan', text: 'Add SSO.' }, ...rounds],
      earlierArtifacts: [],
      handoff: []
    })

    expect(context).toContain('### Spec (plan)')
    expect(context).toContain('### Round 4 (review-findings)')
    expect(context).not.toContain('Round 3')
  })

  it('keeps the newest artifact of each kind from earlier Runs, at most 3, newest first', () => {
    const context = programStepContext({
      runArtifacts: [],
      earlierArtifacts: [
        { title: 'Report 3', kind: 'report', text: '.' },
        { title: 'Plan 3', kind: 'plan', text: '.' },
        { title: 'Report 2', kind: 'report', text: '.' },
        { title: 'Plan 2', kind: 'plan', text: '.' },
        { title: 'Notes', kind: 'notes', text: '.' },
        { title: 'Review', kind: 'review', text: '.' }
      ],
      handoff: []
    })

    expect(context?.match(/^### .*$/gm)).toEqual(['### Report 3 (report)', '### Plan 3 (plan)', '### Notes (notes)'])
  })

  it('cuts a long artifact at the cap and says so', () => {
    const context = programStepContext({
      runArtifacts: [{ title: 'Big', kind: 'report', text: 'x'.repeat(20_000) }],
      earlierArtifacts: [],
      handoff: []
    })

    expect(context).toContain(`${'x'.repeat(6_000)}\n\n[cut: 14000 more characters; the full artifact is on the Run]`)
    expect(context).not.toContain('x'.repeat(6_001))
  })

  it('stays bounded however many rounds the Run has', () => {
    const round = (n: number) => [
      { title: `Findings ${n}`, kind: 'review-findings', text: 'f'.repeat(9_000) },
      { title: `Rebuttal ${n}`, kind: 'rebuttal', text: 'r'.repeat(9_000) }
    ]

    const context = programStepContext({
      taskContext: 'Fix login.',
      runArtifacts: Array.from({ length: 10 }, (_, n) => round(n)).flat(),
      earlierArtifacts: Array.from({ length: 10 }, (_, n) => round(n)).flat(),
      handoff: []
    })

    expect(context?.length).toBeLessThan(30_000)
  })

  it('puts the notes people steered the Run with into a steering section', () => {
    const context = programStepContext({
      runArtifacts: [],
      earlierArtifacts: [],
      handoff: [],
      steering: ['Keep the public API unchanged', 'Skip the docs']
    })

    expect(context).toBe(
      '## Steering\n\nA person following this Run, or Kitman’s oversight, sent these notes since the last agent Step. Follow them:\n\n- Keep the public API unchanged\n- Skip the docs'
    )
  })

  it('carries the answers to the Run’s earlier Questions, with what each declined, before the Intent', () => {
    const context = programStepContext({
      runArtifacts: [],
      earlierArtifacts: [],
      handoff: [],
      answers: [
        {
          prompt: 'Rune needs github.com, which the Runner blocks. How do we go on?',
          options: ['Allow github.com on the Runner and retry', 'Build everything except the Rune UI'],
          answer: 'Build everything except the Rune UI'
        },
        { prompt: 'Which port?', answer: '8080', byDefault: true }
      ],
      intent: 'Goal: Ship it'
    })

    expect(context).toBe(
      [
        '## Answers so far',
        'A person already answered these Questions in this Run. Do not ask them again, and never recommend an option an answer declined. What an answer puts out of scope is settled: report it as the answer says, and do not count it as unmet or as a blocker.',
        '- Rune needs github.com, which the Runner blocks. How do we go on?\n  Answer: Build everything except the Rune UI\n  Declined: Allow github.com on the Runner and retry\n- Which port?\n  Answer: 8080 (taken by default)',
        '## Intent',
        'The Run is held to this. Stay inside it:',
        'Goal: Ship it'
      ].join('\n\n')
    )
  })

  it('names no option as declined by an answer in words, only what was offered', () => {
    const context = programStepContext({
      runArtifacts: [],
      earlierArtifacts: [],
      handoff: [],
      answers: [
        {
          prompt: 'Which failures matter most?',
          options: ['The failing deploys', 'The flaky checks'],
          answer: 'Both, the failing deploys first',
          inWords: true
        }
      ]
    })

    expect(context).toContain(
      '- Which failures matter most?\n  Offered: The failing deploys; The flaky checks\n  Answer, in words: Both, the failing deploys first'
    )
    expect(context).not.toContain('Declined:')
  })

  it('keeps the first answer however many follow it, and cuts only the middle of a long prompt, never an answer', () => {
    const context =
      programStepContext({
        runArtifacts: [],
        earlierArtifacts: [],
        handoff: [],
        answers: [
          { prompt: 'How do we get Rune?', options: ['Allow github.com', 'Leave Rune out'], answer: 'Leave Rune out' },
          ...Array.from({ length: 40 }, (_, index) => ({ prompt: `Question ${index}?`, answer: 'Yes' })),
          {
            prompt: `What next? ${'x'.repeat(BriefAnswerPromptCap)} Should we leave the Rune UI out of scope?`,
            options: ['Yes', 'No'],
            answer: 'Yes'
          },
          {
            prompt: `Context ${'c'.repeat(680)} Should we leave the Rune UI out of scope?`,
            answer: `Fix ${'y'.repeat(800)}`
          }
        ]
      }) ?? ''

    expect(context).toContain('- How do we get Rune?\n  Answer: Leave Rune out\n  Declined: Allow github.com')
    expect(context).toContain('- Question 39?')
    expect(context).toContain(`- What next? ${'x'.repeat(1_000 - 'What next? '.length)} […] x`)
    expect(context).toContain('x Should we leave the Rune UI out of scope?\n  Answer: Yes\n  Declined: No')
    expect(context).toContain(`- Context ${'c'.repeat(680)} Should we leave the Rune UI out of scope?\n  Answer: Fix`)
    expect(context).toContain(`  Answer: Fix ${'y'.repeat(800)}`)
  })

  it('states the Run’s Intent after the ContextPack and before the steering', () => {
    const context = programStepContext({
      taskContext: 'Fix login.',
      runArtifacts: [],
      earlierArtifacts: [],
      handoff: [],
      intent: 'Goal: Fix login',
      steering: ['Skip the docs']
    })

    expect(context).toMatch(
      /^## Task\n\nFix login\.\n\n## Intent\n\nThe Run is held to this\. Stay inside it:\n\nGoal: Fix login\n\n## Steering/
    )
  })
})

describe('validateAgentOutput', () => {
  const schema = { type: 'object', properties: { sources: { type: 'array', items: { type: 'string' } } } }

  it('takes the plain https links an agent cites', () => {
    expect(
      validateAgentOutput(schema, {
        sources: [
          'https://www.postgresql.org/docs/current/sql-notify.html',
          'The spec (https://datatracker.ietf.org/doc/html/rfc9110#section-15.5).'
        ]
      })
    ).toEqual({ ok: true })
  })

  it('refuses a link that could carry a credential, and anything else unsafe', () => {
    for (const source of [
      'https://bucket.s3.amazonaws.com/report.pdf?X-Amz-Signature=abc',
      'https://ada:secret@example.com/repo.git',
      'https://example.com/callback#access_token=abc',
      'https://example.com/a and Bearer abc.def'
    ])
      expect(validateAgentOutput(schema, { sources: [source] })).toMatchObject({ ok: false })
  })
})

describe('validateAgentOutput of prose', () => {
  const schema = { type: 'object', properties: { summary: { type: 'string' } } }

  it('takes a plan longer than a durable field keeps', () => {
    expect(validateAgentOutput(schema, { summary: 'Build KIT-46 first, then KIT-50. '.repeat(100) })).toEqual({
      ok: true
    })
  })

  it('names the field it refuses and why, never its value', () => {
    const refused = validateAgentOutput(schema, { summary: 'x'.repeat(64 * 1024 + 1) })

    expect(refused).toEqual({
      ok: false,
      message: 'Output refused: output.summary is longer than 65536 characters. Correct those fields and submit again.'
    })
    expect(validateAgentOutput(schema, { summary: 'Use token ghp_abcdefghijklmnopqrstuvwxyz0123456789' })).toEqual({
      ok: false,
      message: expect.stringMatching(/^Output refused: output\.summary looks like a (secret|credential)/u)
    })
  })

  it('says which span looked like a credential and which rule it broke, never the span', () => {
    const summary = 'The harness logs in with password: hunter22 on the host.'
    const refused = validateAgentOutput(schema, { summary })
    const start = summary.indexOf('hunter22') + 1

    expect(refused).toEqual({
      ok: false,
      message: `Output refused: output.summary looks like a credential at characters ${start}–${start + 7} (credential-assignment: a value after a word such as token, secret or password). Write a placeholder such as <token> or a secret reference instead, or reword it. Correct those fields and submit again.`
    })
    expect(JSON.stringify(refused)).not.toContain('hunter22')
  })

  it('takes prose about logins, placeholders and secret references', () => {
    expect(
      validateAgentOutput(schema, {
        summary:
          'The access token: kept on the host. Harness logins use token=<your-token>, ${GITLAB_TOKEN} or runner-secret:GITLAB_TOKEN:env, and a token-shaped placeholder such as glpat-xxxxxxxxxxxxxxxxxxxx.'
      })
    ).toEqual({ ok: true })
  })
})

describe('validateAgentOutput with RunFile fields', () => {
  // The JSON Schema the SDK writes for `{ screenshot: RunFile, more: Schema.Array(RunFile) }`.
  const runFileSchema = {
    type: 'object',
    properties: { runFile: { type: 'string' } },
    required: ['runFile'],
    additionalProperties: true
  }

  const schema = {
    type: 'object',
    properties: { screenshot: runFileSchema, more: { type: 'array', items: runFileSchema } },
    required: ['screenshot', 'more'],
    additionalProperties: true
  }

  const files = [
    { id: 'kept', runId: 'run-1', status: 'available', purpose: 'evidence' },
    { id: 'theirs', runId: 'run-2', status: 'available', purpose: 'evidence' },
    { id: 'refused', runId: 'run-1', status: 'refused', purpose: 'evidence' },
    { id: 'session', runId: 'run-1', status: 'available', purpose: 'checkpoint' }
  ] as const

  const cite = (more: string) =>
    validateAgentOutput(
      schema,
      { screenshot: { runFile: 'kept' }, more: [{ runFile: 'kept' }, { runFile: more }] },
      { runId: 'run-1', files }
    )

  it('takes a field naming one of the Run’s available files', () => {
    expect(cite('kept')).toEqual({ ok: true })
  })

  it('refuses a field naming another Run’s file, a refused file, a checkpoint or an unknown id, naming the field', () => {
    expect(cite('theirs')).toEqual({ ok: false, message: '/more/1: theirs is not a file of this Run' })
    expect(cite('refused')).toEqual({
      ok: false,
      message: '/more/1: Run File refused was refused; cite an available file'
    })
    expect(cite('session')).toEqual({ ok: false, message: '/more/1: session is not a file of this Run' })
    expect(cite('missing')).toEqual({ ok: false, message: '/more/1: missing is not a file of this Run' })
  })

  it('names the Run Files an Output cites', () => {
    expect(
      runFileReferences(schema, {
        screenshot: { runFile: 'kept' },
        more: [{ runFile: 'other' }],
        note: { runFile: 'x' }
      })
    ).toEqual([
      { field: '/screenshot', id: 'kept' },
      { field: '/more/0', id: 'other' }
    ])
  })
})

describe('renderStepBriefPrompt', () => {
  it('gives the submit_output call shape, the maxLength rule and what the filter refuses', () => {
    const output = renderStepBriefPrompt({ instruction: 'Fix login.', outputSchema: { type: 'object' } }).split(
      '# Output'
    )[1]

    expect(output).toContain('submit_output({ output: <your Output> })')
    expect(output).toContain('Keep each text field within the maxLength the schema gives.')
    expect(output).toContain(
      'Kitman refuses secrets and credentials, URLs with a query or credentials, absolute local file paths (use repository-relative paths), and pasted logs, diffs, transcripts or source.'
    )
  })
})

describe('programStepInstruction', () => {
  it('names the Kitman tools a Step uses, skill loading among them, within its budget', () => {
    const instruction = programStepInstruction('Fix login.')
    const tools = instruction.slice('Fix login.'.length)

    expect(instruction.startsWith('Fix login.\n\n')).toBe(true)

    for (const tool of ['ask', 'attach_file', 'check_output', 'skills({ name })', 'reload: true'])
      expect(tools).toContain(tool)
    expect(tools).not.toContain('milestone')
    expect(tools).not.toContain('session_update')
    // Always loaded, so about 150 tokens at most.
    expect(tools.length).toBeLessThan(650)
  })

  it('names the skills an Agent lists that no installed Kit provides, and says to follow the fallback', () => {
    expect(
      programStepInstruction('Review.', { missingSkills: ['code-review-and-quality', 'ponytail-review'] })
    ).toContain("Named skills not installed: code-review-and-quality, ponytail-review. Follow the prompt's fallback.")
    expect(programStepInstruction('Review.', { missingSkills: [] })).not.toContain('not installed')
  })
})

describe('programStepInstruction with a run skill', () => {
  it('puts the skill body, without its frontmatter, ahead of the prompt', () => {
    const instruction = programStepInstruction('Fix login.', {
      runSkill: {
        name: 'implement',
        skill: '---\nname: implement\ndisable-model-invocation: true\n---\n\nImplement it.\n'
      }
    })

    expect(instruction).toMatch(
      /^# Run skill: implement\n\nThis Step runs the skill implement, .*\n\nImplement it\.\n\nFix login\./u
    )
    expect(instruction).not.toContain('disable-model-invocation')
  })

  it('says when the skill is not installed, and leaves the prompt to stand alone', () => {
    const instruction = programStepInstruction('Fix login.', { runSkill: { name: 'implement', skill: undefined } })

    expect(instruction.startsWith('Fix login.')).toBe(true)
    expect(instruction).toContain('The skill this Step runs, implement, is not installed. Follow the prompt alone.')
  })
})

describe('extractStepBriefContextMarkdown', () => {
  const outputSchema = { type: 'object', properties: { summary: { type: 'string' } } }

  it('round-trips contextMarkdown rendered after programStepInstruction, even if the content mentions # Context Pack', () => {
    const contextMarkdown = '## Standing Orders\nCheck diffs.\n\n# Context Pack\n\nQuoted text in handoff.'

    const prompt = renderStepBriefPrompt({
      instruction: programStepInstruction('Review.\n\n# Context Pack\n\nExample in instructions.'),
      contextPackMarkdown: contextMarkdown,
      outputSchema
    })

    expect(extractStepBriefContextMarkdown(prompt)).toBe(contextMarkdown)
  })

  it('returns undefined when no Context Pack section was rendered', () => {
    const prompt = renderStepBriefPrompt({
      instruction: programStepInstruction('Review.'),
      outputSchema
    })

    expect(extractStepBriefContextMarkdown(prompt)).toBeUndefined()
  })
})

import type { Question } from '@kitman/core'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test } from 'vitest'
import { questionView } from '~/utils/questionnaire'
import QuestionForm from './QuestionForm.vue'

const split: NonNullable<Question['split']> = {
  taskId: 'task-1',
  entries: [
    {
      title: '# Heading title',
      promise: '- A listed *Promise* with a [link](https://example.com).',
      criteria: ['First line.\nSecond line.', 'Run ```sh\necho hi\n``` in **bold**.']
    },
    { title: 'Plain', promise: 'Plain promise.', criteria: ['One more.'] }
  ]
}

const question: Question = {
  id: 'q-split',
  workspaceId: 'workspace-1',
  runId: 'run-1',
  stepKey: 'next:1',
  waitId: 'wait-split',
  prompt: '# Split this Task?\n\n- It serves two promises\n- Each has its criteria',
  options: ['Split', 'Build it whole'],
  recommended: 'Split',
  recommendationReason: 'Two promises.',
  split,
  acceptsDrafts: false,
  askerWriting: false,
  responderPolicy: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true },
  status: 'open',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z'
}

describe('QuestionForm with a split', () => {
  test('shows the split outside the prompt, each title, Promise and criterion as its literal text', async () => {
    const wrapper = await mountSuspended(QuestionForm, { props: { view: questionView(question) } })
    const prompt = wrapper.get('.kitman-question-prompt')
    const block = wrapper.get('.kitman-split-proposal')

    expect(prompt.findAll('li').map(item => item.text())).toEqual(['It serves two promises', 'Each has its criteria'])
    expect(prompt.find('.kitman-split-proposal').exists()).toBe(false)
    expect(block.get('h3').text()).toBe('Split would move these acceptance criteria to new Tasks')

    const entries = block.findAll('[data-split-entry]')

    expect(entries.map(entry => entry.get('.kitman-split-proposal-entry-heading').text())).toEqual([
      'New Task 1 of 2',
      'New Task 2 of 2'
    ])
    expect(entries[0]?.findAll('dt').map(label => label.text())).toEqual(['Title', 'Promise', 'Criteria'])
    expect(entries[0]?.get('[data-split-title]').element.textContent).toBe('# Heading title')
    expect(entries[0]?.get('[data-split-promise]').element.textContent).toBe(
      '- A listed *Promise* with a [link](https://example.com).'
    )

    const criteria = entries[0]?.findAll('[data-split-criterion]') ?? []

    expect(criteria).toHaveLength(2)
    expect(criteria.map(criterion => criterion.get('.kitman-split-proposal-number').text())).toEqual([
      '1 of 2',
      '2 of 2'
    ])
    expect(criteria[0]?.get('.kitman-split-proposal-text').element.textContent).toBe('First line.\nSecond line.')
    expect(criteria[1]?.get('.kitman-split-proposal-text').element.textContent).toBe(
      'Run ```sh\necho hi\n``` in **bold**.'
    )
    expect(entries[1]?.findAll('[data-split-criterion]')).toHaveLength(1)

    for (const entry of entries)
      expect(entry.findAll('h1, h2, h3, h4, h5, h6, ul, em, strong, a, code, pre, br')).toEqual([])
    expect(block.findAll('li')).toHaveLength(2 + 3)
    expect(block.html()).toContain('kitman-split-proposal-text')
  })
})

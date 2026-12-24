import type { Question } from '@kitman/core'
import { Answer } from '@kitman/core/question-answer'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test, vi } from 'vitest'
import { questionView, type QuestionView } from '~/utils/questionnaire'
import Questionnaire from './Questionnaire.vue'

const question = (id: string, extra: Partial<Question> = {}): Question => ({
  id,
  workspaceId: 'workspace-1',
  runId: 'run-1',
  stepKey: `ask:${id}`,
  waitId: `wait-${id}`,
  prompt: 'The checks pass.\n\n**Open a ChangeRequest?**',
  options: ['Open a ChangeRequest', 'Keep working', 'Stop'],
  optionDescriptions: { 'Keep working': 'Another round of review.' },
  recommended: 'Open a ChangeRequest',
  recommendationReason: 'Every check passed.',
  acceptsDrafts: false,
  askerWriting: false,
  responderPolicy: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true },
  status: 'open',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  ...extra
})

const source = {
  loop: 'Build',
  runTo: '/runs/run-1',
  task: { key: 'KIT-183', title: 'Questionnaire', to: '/work/tasks/KIT-183' },
  stepKey: 'next:1',
  stepTo: '/runs/run-1?step=agent_work%2Fnext%3A1'
}

const mountWith = (questions: readonly Question[]) => {
  const submit = vi.fn<(view: QuestionView, value: string) => Promise<boolean>>(async () => true)

  return mountSuspended(Questionnaire, {
    props: { questions: questions.map(asked => questionView(asked, source)), submit },
    attachTo: document.body
  }).then(wrapper => ({ wrapper, submit }))
}

/** Presses a key where a browser would deliver it: on the element that has focus. */
const press = async (key: string) => {
  const focused = document.activeElement

  if (!(focused instanceof HTMLElement) || focused === document.body) throw new Error('nothing has focus')
  focused.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  await flushPromises()
}

describe('Questionnaire', () => {
  test('shows the options as cards, the recommended one marked, pre-selected and explained', async () => {
    const { wrapper } = await mountWith([question('a')])
    const cards = wrapper.findAll('[role="radio"]')

    expect(cards.map(card => card.attributes('aria-checked'))).toEqual(['true', 'false', 'false'])
    expect(cards[0]?.text()).toContain('Recommended')
    expect(cards[0]?.text()).toContain('Every check passed.')
    expect(cards[1]?.text()).toContain('Another round of review.')
    expect(wrapper.find('strong').text()).toBe('Open a ChangeRequest?')
    expect(wrapper.text()).toContain('KIT-183')
    expect(wrapper.get('a[href="/runs/run-1?step=agent_work%2Fnext%3A1"]').text()).toContain('Transcript')
    wrapper.unmount()
  })

  test('keeps digit keycaps out of the answers it offers', async () => {
    const { wrapper } = await mountWith([question('a')])

    expect(wrapper.findAll('[role="radio"] kbd')).toEqual([])
    expect(wrapper.get('[role="radio"]').attributes('aria-keyshortcuts')).toBe('1')
    wrapper.unmount()
  })

  test('shows a decision by its labels and consequences, and answers with the id of the option picked', async () => {
    const { wrapper, submit } = await mountWith([
      question('a', {
        options: undefined,
        optionDescriptions: undefined,
        recommended: undefined,
        recommendationReason: undefined,
        decision: {
          options: [
            { id: 'new', label: 'New layout', consequence: 'Every page changes.' },
            { id: 'old', label: 'Old layout', consequence: 'Nothing changes.' }
          ],
          recommendation: { option: 'new', why: 'It fits a phone.' }
        }
      })
    ])

    const cards = wrapper.findAll('[role="radio"]')

    expect(cards.map(card => card.attributes('aria-checked'))).toEqual(['true', 'false'])
    expect(cards[0]?.text()).toContain('New layout')
    expect(cards[0]?.text()).toContain('It fits a phone.')
    expect(cards[1]?.text()).toContain('Nothing changes.')
    expect(wrapper.text()).toContain('Answer “New layout”')
    expect(wrapper.find('textarea').exists()).toBe(false)

    await cards[1]?.trigger('click')

    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'old')
    wrapper.unmount()
  })

  test('answers with one click', async () => {
    const { wrapper, submit } = await mountWith([question('a')])

    await wrapper.findAll('[role="radio"]')[2]?.trigger('click')

    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'Stop')
    wrapper.unmount()
  })

  test('takes the recommendation on Enter and an option by its digit, moving through several Questions with progress', async () => {
    const { wrapper, submit } = await mountWith([question('a'), question('b'), question('c')])

    expect(wrapper.text()).toContain('Question 1 of 3')

    await wrapper.vm.focus()
    await flushPromises()
    await press('Enter')

    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a' }), 'Open a ChangeRequest')
    expect(wrapper.text()).toContain('Question 2 of 3')

    await press('2')

    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'b' }), 'Keep working')
    expect(wrapper.text()).toContain('Question 3 of 3')

    await press('ArrowDown')
    await press('Enter')

    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'c' }), 'Keep working')
    expect(wrapper.text()).toContain('All answered')
    expect(wrapper.emitted('done')).toHaveLength(1)
    wrapper.unmount()
  })

  test('sends the typed answer when Enter presses its Answer button, not the recommendation', async () => {
    const { wrapper, submit } = await mountWith([question('a', { freeText: true })])

    await wrapper.get('textarea').setValue('after lunch')
    const button = wrapper.get<HTMLButtonElement>('form button[type="submit"]')

    button.element.focus()
    await button.trigger('keydown', { key: 'Enter' })
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(submit).toHaveBeenCalledTimes(1)
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'after lunch')
    wrapper.unmount()
  })

  test('leaves Enter on a link in the prompt alone', async () => {
    const { wrapper, submit } = await mountWith([question('a', { prompt: 'See [the plan](https://kitman.sh/plan).' })])

    await wrapper.get('a[href="https://kitman.sh/plan"]').trigger('keydown', { key: 'Enter' })
    await flushPromises()

    expect(submit).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  test('without a recommendation, focus selects nothing and Enter answers nothing until an option is picked', async () => {
    const { wrapper, submit } = await mountWith([question('a', { recommended: undefined, informationOnly: true })])
    const cards = wrapper.findAll<HTMLButtonElement>('[role="radio"]')
    const first = cards[0]

    if (first === undefined) throw new Error('no option cards')

    first.element.focus()
    await first.trigger('focus')
    await first.trigger('keydown', { key: 'Enter' })
    await flushPromises()

    expect(cards.map(card => card.attributes('aria-checked'))).toEqual(['false', 'false', 'false'])
    expect(submit).not.toHaveBeenCalled()

    await first.trigger('keydown', { key: 'ArrowDown' })
    await wrapper.findAll('[role="radio"]')[0]?.trigger('keydown', { key: 'Enter' })
    await flushPromises()

    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'Open a ChangeRequest')
    wrapper.unmount()
  })

  test('names the Run the Question comes from and links to it', async () => {
    const { wrapper } = await mountWith([question('a')])

    expect(wrapper.get('a[href="/runs/run-1"]').text()).toContain('Build Run')
    wrapper.unmount()
  })

  test('stays on a Question whose answer was refused, keeps keyboard focus there, and leaves keys typed into the answer box alone', async () => {
    const { wrapper, submit } = await mountWith([question('a', { freeText: true }), question('b')])

    submit.mockResolvedValueOnce(false)
    await wrapper.vm.focus()
    await flushPromises()
    await press('3')

    expect(wrapper.text()).toContain('Question 1 of 2')
    expect(document.activeElement?.getAttribute('data-question-option')).toBe('Open a ChangeRequest')

    await wrapper.get('textarea').trigger('keydown', { key: '1' })

    expect(submit).toHaveBeenCalledTimes(1)

    await press('2')

    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a' }), 'Keep working')
    wrapper.unmount()
  })

  test('focuses the recommended words of a Question without options, so Enter takes them', async () => {
    const { wrapper, submit } = await mountWith([
      question('a', { options: undefined, recommended: 'main', recommendationReason: 'It is the default branch.' })
    ])

    await wrapper.vm.focus()
    await flushPromises()

    const focused = document.activeElement

    if (!(focused instanceof HTMLElement)) throw new Error('nothing has focus')
    expect(focused.hasAttribute('data-question-suggestion')).toBe(true)
    focused.click()
    await flushPromises()

    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'main')
    wrapper.unmount()
  })

  test('asks for a structured answer in JSON, saying what it accepts, even with no description', async () => {
    const { wrapper } = await mountWith([
      question('a', {
        options: undefined,
        optionDescriptions: undefined,
        freeText: false,
        answerSchema: Answer.struct({ approve: Answer.literal(true) }),
        recommended: '{"approve":true}'
      })
    ])

    const box = wrapper.get('textarea')
    const hint = wrapper.get(`#${box.attributes('aria-describedby')}`)

    expect(wrapper.get(`label[for="${box.attributes('id')}"]`).text()).toBe('Answer in JSON')
    expect(hint.text()).toBe('Answer in JSON: JSON like {"approve":true}')
    wrapper.unmount()
  })

  test('shows a decision’s options by label, beside its structured answer, and sends the picked id', async () => {
    const { wrapper, submit } = await mountWith([
      question('a', {
        options: undefined,
        optionDescriptions: undefined,
        recommended: undefined,
        recommendationReason: undefined,
        answerSchema: Answer.struct({ approve: Answer.literal(true) }),
        decision: {
          options: [
            { id: 'approve', label: 'Approve', consequence: 'Approves its head.', action: 'Approve !42' },
            { id: 'request_changes', label: 'Request changes', consequence: 'Requests changes on it.' }
          ],
          recommendation: { option: 'approve', why: 'Every check passed.' }
        }
      })
    ])

    const cards = wrapper.findAll('[data-question-option]')

    expect(cards.map(card => card.get('.kitman-question-option-label').text())).toEqual([
      expect.stringContaining('Approve'),
      'Request changes'
    ])
    expect(cards[0]?.text()).toContain('Every check passed.')
    expect(wrapper.text()).toContain('Answer “Approve”')
    expect(wrapper.text()).toContain('Or answer in JSON: ')

    await cards[1]?.trigger('click')
    await flushPromises()

    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'request_changes')
    wrapper.unmount()
  })

  test('opens the Question asked for when focused with its id', async () => {
    const { wrapper } = await mountWith([question('a'), question('b', { prompt: 'Second **question**' })])

    await wrapper.vm.focus('b')
    await flushPromises()

    expect(wrapper.text()).toContain('Question 2 of 2')
    expect(wrapper.text()).toContain('Second question')
    expect(wrapper.get('.kitman-question').element.contains(document.activeElement)).toBe(true)
    wrapper.unmount()
  })
})

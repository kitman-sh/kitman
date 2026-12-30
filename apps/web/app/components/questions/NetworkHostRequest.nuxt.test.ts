import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { Question } from '@kitman/core'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { ref } from 'vue'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import { questionView } from '~/utils/questionnaire'
import QuestionForm from './QuestionForm.vue'

const person = vi.hoisted(() => ({ id: 'user-1', role: 'member', inTeam: true }))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref({ actorType: 'human', userId: person.id, workspaceRole: person.role })
}))

beforeEach(() => {
  Object.assign(person, { id: 'user-1', role: 'member', inTeam: true })
})

const host = `${'a-long-label.'.repeat(12)}docs.example.com:8443`

const request: Question = {
  id: 'q-host',
  workspaceId: 'ws-1',
  teamId: 'team-1',
  runId: 'run-1',
  stepKey: 'research',
  waitId: 'wait-1',
  prompt: 'The prompt in words',
  options: ['This Run', 'This Team', 'This Workspace', 'Refuse'],
  recommended: 'This Run',
  networkHost: { host, reason: 'It holds the <b>API reference</b>.' },
  humanOnly: true,
  acceptsDrafts: false,
  askerWriting: false,
  responderPolicy: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true },
  status: 'open',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z'
}

const mountFor = async (question: Question = request, pending = false) => {
  const answer = async () => Response.json({ items: [{ id: 'team-1', name: 'Platform', isMember: person.inTeam }] })

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', answer))]]
  })

  const wrapper = await mountSuspended(QuestionForm, {
    props: { view: questionView(question), pending },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()
  await vi.waitFor(() => {
    if (question.teamId !== undefined && person.inTeam && wrapper.text().includes('Only a member of the Team'))
      throw new Error('the Teams are still being read')
  })

  return wrapper
}

const levels = (wrapper: VueWrapper) =>
  wrapper.findAll('[role="radio"]').map(radio => ({
    level: radio.attributes('value'),
    chosen: radio.attributes('aria-checked') === 'true',
    disabled: radio.attributes('disabled') !== undefined
  }))

const levelText = (wrapper: VueWrapper, level: string) => wrapper.get(`[data-host-level="${level}"]`).text()

const button = (wrapper: VueWrapper, label: string) => {
  const found = wrapper.findAll('button').find(candidate => candidate.text() === label)

  if (found === undefined) throw new Error(`no button ${label}`)

  return found
}

describe('the Question of an agent that asks for a host', () => {
  test('has This Run chosen at first, and sends it with one press', async () => {
    const wrapper = await mountFor()

    expect(levels(wrapper).filter(({ chosen }) => chosen)).toEqual([
      { level: 'This Run', chosen: true, disabled: false }
    ])

    await button(wrapper, 'Allow').trigger('click')

    expect(wrapper.emitted('answer')).toEqual([['This Run']])
  })

  test("shows the whole host, the Step, and the reason as the agent's own words", async () => {
    const wrapper = await mountFor()

    expect(wrapper.get('[data-host]').text()).toBe(host)
    expect(wrapper.get('[data-host-step]').text()).toBe('research')
    expect(wrapper.get('figure').text()).toContain("In the agent's words")
    expect(wrapper.get('blockquote').text()).toBe('It holds the <b>API reference</b>.')
    expect(wrapper.text()).not.toContain('The prompt in words')
  })

  test('disables the Workspace level for a member, saying who may allow it', async () => {
    const wrapper = await mountFor()

    expect(levels(wrapper)).toContainEqual({ level: 'This Workspace', chosen: false, disabled: true })
    expect(levelText(wrapper, 'This Workspace')).toContain('Takes a Workspace owner or admin.')
    expect(levels(wrapper)).toContainEqual({ level: 'This Team', chosen: false, disabled: false })
    expect(levelText(wrapper, 'This Team')).not.toContain('Takes a member')
  })

  test('disables the Team level for who is not in the Team, saying who may allow it', async () => {
    person.inTeam = false
    const wrapper = await mountFor()

    expect(levels(wrapper)).toContainEqual({ level: 'This Team', chosen: false, disabled: true })
    expect(levelText(wrapper, 'This Team')).toContain('Takes a member of the Team, or a Workspace owner or admin.')
  })

  test('lets a Workspace admin allow it for the Workspace', async () => {
    Object.assign(person, { id: 'user-2', role: 'admin', inTeam: false })
    const wrapper = await mountFor()

    await wrapper.get('[role="radio"][value="This Workspace"]').trigger('click')
    await button(wrapper, 'Allow').trigger('click')

    expect(wrapper.emitted('answer')).toEqual([['This Workspace']])
  })

  test('says that a repository takes a ChangeRequest, and offers no level the Run does not have', async () => {
    const { teamId: _, ...withoutTeam } = request
    const wrapper = await mountFor({ ...withoutTeam, options: ['This Run', 'This Workspace', 'Refuse'] })

    expect(levels(wrapper).map(({ level }) => level)).toEqual(['This Run', 'This repository', 'This Workspace'])
    expect(levels(wrapper)).toContainEqual({ level: 'This repository', chosen: false, disabled: true })
    expect(levelText(wrapper, 'This repository')).toMatch(/ChangeRequest.*kitman\.config\.ts/u)
  })

  test('lets who may answer the Run allow it for the repository where the Question offers that', async () => {
    const wrapper = await mountFor({
      ...request,
      options: ['This Run', 'This repository', 'This Team', 'This Workspace', 'Refuse']
    })

    expect(levels(wrapper).map(({ level }) => level)).toEqual([
      'This Run',
      'This repository',
      'This Team',
      'This Workspace'
    ])
    expect(levelText(wrapper, 'This repository')).toMatch(/ChangeRequest.*kitman\.config\.ts/u)

    await wrapper.get('[role="radio"][value="This repository"]').trigger('click')
    await button(wrapper, 'Allow').trigger('click')

    expect(wrapper.emitted('answer')).toEqual([['This repository']])
  })

  test('refuses with one press, whatever level is chosen', async () => {
    const wrapper = await mountFor()

    await button(wrapper, 'Refuse').trigger('click')

    expect(wrapper.emitted('answer')).toEqual([['Refuse']])
  })

  test('gives who may not answer the Run no answer to send, saying who may', async () => {
    person.id = 'user-3'
    const wrapper = await mountFor()

    expect(levels(wrapper).every(({ disabled }) => disabled)).toBe(true)
    expect(button(wrapper, 'Allow').attributes('disabled')).toBeDefined()
    expect(button(wrapper, 'Refuse').attributes('disabled')).toBeDefined()
    expect(wrapper.get('[data-question-read-only]').text()).toContain('Only who requested the Run')
  })

  test('sends nothing more while an answer is being sent', async () => {
    const wrapper = await mountFor(request, true)

    await button(wrapper, 'Refuse').trigger('click')

    expect(wrapper.emitted('answer')).toBeUndefined()
  })

  test('asks in the prompt where the reason was never stored', async () => {
    const wrapper = await mountFor({ ...request, networkHost: { host } })

    expect(wrapper.text()).toContain('The prompt in words')
    expect(wrapper.find('blockquote').exists()).toBe(false)
  })
})

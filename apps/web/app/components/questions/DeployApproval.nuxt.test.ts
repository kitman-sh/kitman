import type { DeployFilesQuestion, Question } from '@kitman/core'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { ref } from 'vue'
import { questionView } from '~/utils/questionnaire'
import QuestionForm from './QuestionForm.vue'

const person = vi.hoisted(() => ({ role: 'admin' }))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref({ actorType: 'human', userId: 'user-1', workspaceRole: person.role })
}))

beforeEach(() => {
  person.role = 'admin'
})

const page = (tag: string, path: string) => `https://github.com/acme/platform/blob/${tag}/${path}`

const read = (tag: string, path: string) =>
  ({ tag, status: 'read', hash: 'a'.repeat(40), url: page(tag, path) }) as const

const changed: DeployFilesQuestion = {
  target: 'production',
  tag: 'v1.4.0',
  scriptTag: 'v1.4.0',
  approvedTag: 'v1.3.0',
  files: ['.kitman/deploy', 'infra/charts'].map(path => ({
    path,
    approved: read('v1.3.0', path),
    asked: read('v1.4.0', path)
  })),
  adminsReadIt: true
}

const question = (deployFiles: DeployFilesQuestion): Question => ({
  id: 'q-deploy',
  workspaceId: 'ws-1',
  runId: 'run-1',
  stepKey: 'deploy',
  waitId: 'wait-1',
  prompt: 'The prompt in words',
  decision: {
    options: [
      { id: 'approve', label: 'Approve', consequence: 'Runs this deploy' },
      { id: 'refuse', label: 'Refuse', consequence: 'Runs nothing' }
    ],
    recommendation: { option: 'refuse', why: 'Read the files first.' }
  },
  deployFiles,
  humanOnly: true,
  acceptsDrafts: false,
  askerWriting: false,
  responderPolicy: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
  status: 'open',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z'
})

const mountFor = (deployFiles: DeployFilesQuestion) =>
  mountSuspended(QuestionForm, { props: { view: questionView(question(deployFiles)) } })

describe('the Question that approves a deploy', () => {
  test('links both versions of each changed file and chooses no answer at first', async () => {
    const wrapper = await mountFor(changed)
    const files = wrapper.findAll('[data-deploy-file]')

    expect(files.map(file => file.findAll('a').map(link => link.attributes('href')))).toEqual([
      [page('v1.3.0', '.kitman/deploy'), page('v1.4.0', '.kitman/deploy')],
      [page('v1.3.0', 'infra/charts'), page('v1.4.0', 'infra/charts')]
    ])
    expect(files[0]?.text()).toContain('.kitman/deploy')
    expect(wrapper.get('[data-deploy-target]').text()).toBe('production')
    expect(wrapper.get('[data-deploy-tag]').text()).toBe('v1.4.0')
    expect(wrapper.get('[data-deploy-script-tag]').text()).toBe('v1.4.0')
    expect(wrapper.get('[data-deploy-why]').text()).toContain('not as a person last approved them, at v1.3.0')
    expect(wrapper.text()).not.toContain('The prompt in words')

    const answers = wrapper.findAll('[data-question-option]')

    expect(answers.map(option => option.attributes('data-question-option'))).toEqual(['approve', 'refuse'])
    expect(answers.map(option => option.text())).toEqual([
      expect.stringContaining('Runs this deploy'),
      expect.stringContaining('Read the files first.')
    ])
    expect(answers.map(option => option.attributes('aria-checked'))).toEqual(['false', 'false'])

    await wrapper.get('.kitman-question').trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('answer')).toBeUndefined()

    await answers[1]?.trigger('click')
    expect(wrapper.emitted('answer')).toEqual([['refuse']])
  })

  test('still offers the answers of a Question that was open before the decision schema', async () => {
    const { decision: _decision, ...asked } = question(changed)

    const view = questionView({ ...asked, options: ['Approve', 'Refuse'] })
    const wrapper = await mountSuspended(QuestionForm, { props: { view } })

    await wrapper.findAll('[data-question-option]')[0]?.trigger('click')
    expect(wrapper.emitted('answer')).toEqual([['Approve']])
  })

  test('says that a first deploy has nothing approved before, and which newer tag supplies the script', async () => {
    const { approvedTag: _approved, ...first } = changed

    const wrapper = await mountFor({
      ...first,
      scriptTag: 'v1.5.0',
      files: [{ path: '.kitman/deploy', asked: read('v1.5.0', '.kitman/deploy') }]
    })

    expect(wrapper.get('h3').text()).toBe('Approve the first deploy to production?')
    expect(wrapper.get('[data-deploy-why]').text()).toContain('No one has approved how production deploys yet')
    expect(wrapper.get('[data-deploy-script-tag]').text()).toContain('v1.5.0, a newer tag a person chose')
    expect(wrapper.findAll('[data-deploy-file] a')).toHaveLength(1)
    expect(wrapper.text()).not.toContain('Not a deploy file before')
  })

  test('says which file could not be read and that approving covers this deploy alone', async () => {
    const wrapper = await mountFor({
      ...changed,
      files: [
        {
          path: 'infra/charts',
          approved: read('v1.3.0', 'infra/charts'),
          asked: { tag: 'v1.4.0', status: 'unread', reason: 'the forge cut its list short' }
        },
        { path: 'infra/old.yaml', approved: read('v1.3.0', 'infra/old.yaml') },
        { path: 'infra/new.yaml', asked: read('v1.4.0', 'infra/new.yaml') },
        {
          path: '.kitman/deploy',
          approved: read('v1.3.0', '.kitman/deploy'),
          asked: { tag: 'v1.4.0', status: 'absent' }
        }
      ]
    })

    const [unread, dropped, added, absent] = wrapper.findAll('[data-deploy-file]').map(file => file.text())

    expect(unread).toContain('Kitman could not read it: the forge cut its list short')
    expect(dropped).toContain('No longer a deploy file')
    expect(added).toContain('Not a deploy file before')
    expect(absent).toContain('no such file')
    expect(wrapper.get('[data-deploy-unread]').text()).toMatch(/covers\s+this deploy alone/u)
  })

  test('gives a member who is no admin no answer to choose, by click or key', async () => {
    person.role = 'member'
    const wrapper = await mountFor({ ...changed, adminsReadIt: false })

    expect(wrapper.findAll('[data-deploy-file]')).toHaveLength(2)
    expect(wrapper.find('[data-question-option]').exists()).toBe(false)
    expect(wrapper.get('[data-question-read-only]').text()).toContain('Only an owner or admin')
    expect(wrapper.get('[data-deploy-unseen]').text()).toContain('can add one to answer')

    await wrapper.get('.kitman-question').trigger('keydown', { key: '1' })
    expect(wrapper.emitted('answer')).toBeUndefined()
  })
})

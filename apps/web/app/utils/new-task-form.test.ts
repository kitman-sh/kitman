import { describe, expect, test } from 'vitest'
import { applyTemplate, editField, newTaskForm, newTaskSubmission } from './new-task-form'

const bugReport = {
  id: 'template-bug',
  name: 'Bug report',
  typeId: 'type-bug',
  loop: 'build',
  body: 'What happened, and what you expected.',
  acceptanceCriteria: ['A test reproduces it'],
  labelIds: ['label-flaky']
}

const incident = {
  id: 'template-incident',
  name: 'Incident',
  typeId: 'type-incident',
  body: 'Timeline and impact.',
  acceptanceCriteria: ['A postmortem is linked'],
  labelIds: ['label-sev']
}

describe('the New Task form', () => {
  test('applying a template fills Type, Loop, body, criteria and Labels, and hands the Task to its Loop', () => {
    const form = applyTemplate(newTaskForm('team-pla'), bugReport)

    expect(form).toMatchObject({
      templateId: 'template-bug',
      typeId: 'type-bug',
      loop: 'build',
      handOff: true,
      body: 'What happened, and what you expected.',
      acceptanceCriteria: ['A test reproduces it'],
      labelIds: ['label-flaky'],
      teamId: 'team-pla',
      title: ''
    })
  })

  test('changing the template replaces only the fields the person has not edited', () => {
    const edited = editField(
      editField(applyTemplate(newTaskForm('team-pla'), bugReport), 'body', 'Retries vanish after the third attempt.'),
      'labelIds',
      ['label-webhooks']
    )

    const form = applyTemplate(editField(edited, 'title', 'Retries are invisible'), incident)

    expect(form).toMatchObject({
      templateId: 'template-incident',
      title: 'Retries are invisible',
      body: 'Retries vanish after the third attempt.',
      labelIds: ['label-webhooks'],
      typeId: 'type-incident',
      acceptanceCriteria: ['A postmortem is linked'],
      handOff: false
    })
    expect(form.loop).toBeUndefined()
    expect(applyTemplate(form, undefined)).toMatchObject({
      body: 'Retries vanish after the third attempt.',
      acceptanceCriteria: []
    })
  })

  test('a Loop the person chose is kept when another template is applied', () => {
    const chosen = editField(editField(newTaskForm('team-pla'), 'handOff', true), 'loop', 'review')

    expect(applyTemplate(chosen, bugReport)).toMatchObject({ loop: 'review', handOff: true })
  })

  test('with the toggle on and no Loop chosen, the form will not submit, and says so on the Loop', () => {
    const form = editField(editField(newTaskForm('team-pla'), 'title', 'Retries are invisible'), 'handOff', true)

    expect(newTaskSubmission(form)).toEqual({ ok: false, errors: { loop: 'Choose the Loop to hand it to' } })
    expect(newTaskSubmission(editField(form, 'loop', 'build'))).toMatchObject({ ok: true, loop: 'build' })
  })

  test('a Task needs a title, and leaves out what was left empty', () => {
    expect(newTaskSubmission(editField(newTaskForm('team-pla'), 'title', '  '))).toEqual({
      ok: false,
      errors: { title: 'Give the Task a title' }
    })

    const form = editField(
      editField(
        editField(applyTemplate(newTaskForm('team-pla'), incident), 'title', ' Database failover stalls '),
        'projectId',
        'project-reliability'
      ),
      'repoBindingId',
      'repo-api'
    )

    expect(newTaskSubmission(form)).toEqual({
      ok: true,
      task: {
        teamId: 'team-pla',
        title: 'Database failover stalls',
        description: 'Timeline and impact.',
        typeId: 'type-incident',
        projectId: 'project-reliability',
        repoBindingId: 'repo-api',
        acceptanceCriteria: ['A postmortem is linked'],
        labelIds: ['label-sev']
      }
    })
    expect(newTaskSubmission(editField(newTaskForm('team-pla'), 'title', 'Bare'))).toEqual({
      ok: true,
      task: { teamId: 'team-pla', title: 'Bare' }
    })
    expect(
      newTaskSubmission(
        editField(editField(newTaskForm('team-pla'), 'title', 'Typed'), 'acceptanceCriteria', [' One ', '', '  '])
      )
    ).toMatchObject({ ok: true, task: { acceptanceCriteria: ['One'] } })
    expect(
      newTaskSubmission(editField(editField(newTaskForm('team-pla'), 'title', 'Typed'), 'acceptanceCriteria', ['']))
    ).not.toHaveProperty('task.acceptanceCriteria')
  })

  test('submits a Promise and Out of scope list when given, and keeps them when the template changes', () => {
    const titled = editField(newTaskForm('team-pla'), 'title', 'Export invoices')

    const form = applyTemplate(
      editField(editField(titled, 'promise', ' A Team can export its invoices. '), 'outOfScope', [' PDF ', '']),
      bugReport
    )

    expect(newTaskSubmission(form)).toMatchObject({
      ok: true,
      task: { promise: 'A Team can export its invoices.', outOfScope: ['PDF'] }
    })
    expect(newTaskSubmission(editField(titled, 'promise', '  '))).toEqual({
      ok: true,
      task: { teamId: 'team-pla', title: 'Export invoices' }
    })
  })

  test('a Loop chosen with the toggle off starts nothing', () => {
    const form = editField(applyTemplate(newTaskForm('team-pla'), bugReport), 'title', 'Retries are invisible')

    expect(newTaskSubmission(editField(form, 'handOff', false))).not.toHaveProperty('loop')
  })
})

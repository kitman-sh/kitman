import { describe, expect, test } from 'vitest'
import * as Schema from 'effect/Schema'
import {
  NotificationPayload,
  notificationPreferenceOf,
  readableNotificationPayload,
  renderNotification
} from './notification'

describe('readableNotificationPayload', () => {
  test('clips stored text the payload schema would refuse, so the Inbox still reads', () => {
    const payload = readableNotificationPayload({
      cause: 'x'.repeat(531),
      missing: ['y'.repeat(600)],
      taskKey: 'KIT-1'
    })

    expect(payload.cause).toHaveLength(500)
    expect(payload.taskKey).toBe('KIT-1')
    expect(Schema.decodeSync(NotificationPayload)(payload)).toEqual(payload)
  })
})

describe('renderNotification', () => {
  test('says what a drafted Project Update was written from, and links its Project', () => {
    const subject = { kind: 'mission_update', id: 'draft-1' } as const
    const project = { projectId: 'project-1', projectName: 'Launch' }

    expect(
      renderNotification({
        kind: 'update_drafted',
        subject,
        payload: { ...project, writtenFrom: { runs: 6, taskChanges: 9, since: '2026-10-20T08:00:00.000Z' } }
      })
    ).toEqual({
      title: 'Launch: a draft Update is ready for you',
      body: 'Written from 6 Runs and 9 Task changes since Oct 20.',
      link: '/missions/project-1'
    })
    expect(
      renderNotification({
        kind: 'update_drafted',
        subject,
        payload: { ...project, writtenFrom: { runs: 1, taskChanges: 0 } }
      }).body
    ).toBe('Written from 1 Run and 0 Task changes since the Project began.')
  })

  test('names the repositories that need tokens, how many more, the day and the command', () => {
    const rendered = renderNotification({
      kind: 'forge_tokens_needed',
      subject: { kind: 'forge_connection', id: 'connection-1' },
      payload: {
        host: 'gitlab.example',
        repositories: ['acme/app', 'acme/web'],
        moreRepositories: 2,
        endsAt: '2027-01-24T12:00:00.000Z'
      }
    })

    expect(rendered).toEqual({
      title: 'Runners need tokens for gitlab.example',
      body: "Kitman cannot make tokens there, so each repository needs one for fetch and one for push: acme/app, acme/web, 2 more you may not see here. Until Jan 24, 2027 Runners still get the connection's own token; after that a transfer without one fails. Enter each with <command> | kitman repo token set <repository> --purpose fetch|push.",
      link: '/settings/forges'
    })
  })

  test("tells a Project's lead every file its branch conflicts on, and links the delivering ChangeRequest", () => {
    const files = Array.from({ length: 3 }, (_, index) => `src/${'x'.repeat(300)}-${index}.ts`)

    const rendered = renderNotification({
      kind: 'delivery_conflicted',
      subject: { kind: 'mission', id: 'project-1' },
      payload: readableNotificationPayload({
        loopTitle: 'Land',
        projectName: 'Launch',
        branch: 'release/next',
        base: 'master',
        files,
        moreFiles: 2,
        runId: 'run-1',
        changeRequestUrl: 'https://code/9'
      })
    })

    expect(rendered).toEqual({
      title: 'Launch: release/next conflicts with master',
      body: `Land could not settle it. It conflicts on ${files.join(', ')}, and 2 more the Run names.`,
      link: 'https://code/9'
    })
  })

  test("names no file to a lead outside the Run's Team, and links the Project", () => {
    expect(
      renderNotification({
        kind: 'delivery_conflicted',
        subject: { kind: 'mission', id: 'project-1' },
        payload: {
          loopTitle: 'Land',
          projectName: 'Launch',
          projectId: 'project-1',
          branch: 'release/next',
          base: 'master'
        }
      })
    ).toEqual({
      title: 'Launch: release/next conflicts with master',
      body: 'Land could not settle it. It ran in a Team you are not in; ask that Team which files conflict.',
      link: '/missions/project-1'
    })
  })

  test('keeps at most a hundred files, counting the rest', () => {
    const files = Array.from({ length: 130 }, (_, index) => `f${index}`)

    expect(readableNotificationPayload({ files })).toEqual({ files: files.slice(0, 100), moreFiles: 30 })
  })

  test('names the Loop, the Task and the cause, and links the Run', () => {
    expect(
      renderNotification({
        kind: 'question_waiting',
        subject: { kind: 'run', id: 'run-1' },
        payload: { loopTitle: 'Build', taskKey: 'ENG-1', taskTitle: 'Add a greeting', cause: 'scope' }
      })
    ).toEqual({
      title: 'Build is waiting on your answer',
      body: 'ENG-1 Add a greeting: the Question "scope" is open.',
      link: '/runs/run-1'
    })
  })

  test('names the host an agent asks for, and does not say its Run waits', () => {
    expect(
      renderNotification({
        kind: 'question_waiting',
        subject: { kind: 'run', id: 'run-1' },
        payload: { loopTitle: 'Build', cause: 'fix:1', requestedHost: 'docs.example.com' }
      })
    ).toEqual({
      title: 'Build asks to reach a host',
      body: 'The Step "fix:1" asks to reach docs.example.com, and works on meanwhile.',
      link: '/runs/run-1'
    })
  })

  test('asks whose decision an answered PM interruption was, and links the Run', () => {
    expect(
      renderNotification({
        kind: 'question_rating',
        subject: { kind: 'run', id: 'run-1' },
        payload: { loopTitle: 'Build', taskKey: 'ENG-1', taskTitle: 'Add a greeting', cause: 'scope' }
      })
    ).toEqual({
      title: 'Build: was this yours to decide?',
      body: 'ENG-1 Add a greeting: the PM put the Question "scope" to you, and it is answered. Rate whether it was yours to decide.',
      link: '/runs/run-1'
    })
  })

  test("says why a Mission's PM passed a Question on", () => {
    expect(
      renderNotification({
        kind: 'question_waiting',
        subject: { kind: 'run', id: 'run-1' },
        payload: { loopTitle: 'Build', cause: 'scope', reason: 'Passed: Kitman refused its answer: Expected a number' }
      }).body
    ).toBe(
      'The Question "scope" is open. The PM passed it to you: Passed: Kitman refused its answer: Expected a number'
    )
  })

  test('links the ChangeRequest a Run left ready for review', () => {
    expect(
      renderNotification({
        kind: 'review_ready',
        subject: { kind: 'run', id: 'run-1' },
        payload: { loopTitle: 'Build', cause: 'completed', changeRequestUrl: 'https://code/1' }
      })
    ).toEqual({
      title: 'Build is ready for review',
      body: 'The ChangeRequest is ready for review.',
      link: 'https://code/1'
    })
  })

  test('asks the Delivery Owner to approve the head a Run waits on, on the Run page', () => {
    expect(
      renderNotification({
        kind: 'review_ready',
        subject: { kind: 'run', id: 'run-1' },
        payload: { loopTitle: 'Conductor', taskKey: 'KIT-1', cause: 'approval', changeRequestUrl: 'https://code/1' }
      })
    ).toEqual({
      title: 'Conductor is waiting on your approval',
      body: 'KIT-1: the ChangeRequest waits on a person to approve its head.',
      link: '/runs/run-1'
    })
  })

  test('tells the Delivery Owner a Run left work open on a ChangeRequest that is still open, on the Run page', () => {
    expect(
      renderNotification({
        kind: 'review_ready',
        subject: { kind: 'run', id: 'run-1' },
        payload: { loopTitle: 'Conductor', taskKey: 'KIT-1', cause: 'partial', changeRequestUrl: 'https://code/1' }
      })
    ).toEqual({
      title: 'Conductor stopped with work left',
      body: 'KIT-1: its ChangeRequest is still open and waits on you to take it on.',
      link: '/runs/run-1'
    })
  })

  test('says a Run finished, and that no Runner can take a Run', () => {
    expect(
      renderNotification({
        kind: 'run_finished',
        subject: { kind: 'run', id: 'run-1' },
        payload: { loopTitle: 'Build' }
      })
    ).toEqual({ title: 'Build finished', body: 'The Run completed.', link: '/runs/run-1' })
    expect(
      renderNotification({
        kind: 'run_finished',
        subject: { kind: 'run', id: 'run-1' },
        payload: { loopTitle: 'Allow a host', cause: 'discarded', reason: 'It also changed checks.unit.' }
      })
    ).toEqual({ title: 'Allow a host left no change', body: 'It also changed checks.unit.', link: '/runs/run-1' })
    expect(
      renderNotification({ kind: 'no_runner', subject: { kind: 'run', id: 'run-1' }, payload: { loopTitle: 'Build' } })
    ).toEqual({ title: 'Build is waiting for a Runner', body: 'No eligible Runner is online.', link: '/runs/run-1' })
    expect(
      renderNotification({
        kind: 'no_runner',
        subject: { kind: 'runner', id: 'runner-1' },
        payload: { reason: 'It waits to deploy.' }
      })
    ).toEqual({
      title: 'A deploy is waiting for a Runner',
      body: 'It waits to deploy.',
      link: '/runners?runner=runner-1'
    })
    expect(
      renderNotification({
        kind: 'no_runner',
        subject: { kind: 'runner', id: 'runner-1' },
        payload: { cause: 'approval', reason: 'It waits for an admin.' }
      })
    ).toMatchObject({ title: 'A deploy is waiting for approval', body: 'It waits for an admin.' })
  })

  test('says what happened to a Task, and links it', () => {
    const task = { taskKey: 'ENG-1', taskTitle: 'Add a greeting' }
    const subject = { kind: 'task', id: 'task-1' } as const

    expect(renderNotification({ kind: 'assigned', subject, payload: task })).toEqual({
      title: 'ENG-1 Add a greeting',
      body: 'Assigned to you.',
      link: '/work/tasks/ENG-1'
    })
    expect(renderNotification({ kind: 'mentioned', subject, payload: task }).body).toBe('You were mentioned.')
    expect(renderNotification({ kind: 'commented', subject, payload: task }).body).toBe('New comment.')
    expect(renderNotification({ kind: 'state_changed', subject, payload: { ...task, state: 'Done' } }).body).toBe(
      'Moved to Done.'
    )
    expect(
      renderNotification({ kind: 'run_progress', subject, payload: { ...task, loopTitle: 'Build', cause: 'started' } })
        .body
    ).toBe('Build started.')
    expect(
      renderNotification({ kind: 'run_progress', subject, payload: { ...task, loopTitle: 'Build', cause: 'failed' } })
        .body
    ).toBe('Build failed.')
    expect(
      renderNotification({ kind: 'change_request_update', subject, payload: { ...task, cause: 'changes_requested' } })
        .body
    ).toBe('Changes were requested on its ChangeRequest.')
    expect(
      renderNotification({ kind: 'change_request_update', subject, payload: { ...task, cause: 'merged' } }).body
    ).toBe('Its ChangeRequest merged.')
    expect(
      renderNotification({ kind: 'start_blocked', subject, payload: { ...task, missing: ['loop', 'repository'] } }).body
    ).toBe('Agents could not pick it up: choose a Loop and a repository.')
    expect(
      renderNotification({
        kind: 'start_blocked',
        subject,
        payload: { ...task, missing: ['change_request_repository_mismatch'], cause: 'The ChangeRequest is elsewhere.' }
      }).body
    ).toBe('Agents could not pick it up: The ChangeRequest is elsewhere.')
    expect(
      renderNotification({
        kind: 'start_blocked',
        subject,
        payload: {
          ...task,
          missing: ['changeRequestId'],
          choices: ['https://gitlab.com/a/-/merge_requests/1', 'https://gitlab.com/a/-/merge_requests/2']
        }
      }).body
    ).toBe(
      'Agents could not pick it up: choose a ChangeRequest, one of https://gitlab.com/a/-/merge_requests/1, https://gitlab.com/a/-/merge_requests/2.'
    )
  })

  test('asks for a decision on a Proposal', () => {
    expect(
      renderNotification({
        kind: 'proposal_waiting',
        subject: { kind: 'proposal', id: 'proposal-1' },
        payload: { proposalTitle: 'Raise the budget' }
      })
    ).toEqual({
      title: 'Raise the budget',
      body: 'A Proposal is waiting on your decision.',
      link: '/knowledge?tab=proposals'
    })
  })

  test('says how a Run with no Task failed', () => {
    expect(
      renderNotification({
        kind: 'run_failed',
        subject: { kind: 'run', id: 'run-1' },
        payload: { loopTitle: 'Review', cause: 'expired' }
      })
    ).toEqual({ title: 'Review expired', body: 'The Run expired.', link: '/runs/run-1' })
  })

  test('says a finished Run is not aligned, rather than naming a constraint', () => {
    expect(
      renderNotification({
        kind: 'drift_unresolved',
        subject: { kind: 'run', id: 'run-1' },
        payload: { loopTitle: 'Build', taskKey: 'ENG-1', taskTitle: 'Add a greeting', cause: 'alignment' }
      })
    ).toEqual({
      title: 'Build finished not aligned',
      body: 'ENG-1 Add a greeting: the Run did not do what its Intent asked.',
      link: '/runs/run-1'
    })
  })

  test('renders flagged Agent Rule notifications in plain words instead of raw flag tokens', () => {
    expect(
      renderNotification({
        kind: 'agent_rule_flagged',
        subject: { kind: 'agent_rule', id: 'rule-1' },
        payload: { cause: 'agent=coder', reason: 'agent_missing: coder, skill_missing: legacy' }
      })
    ).toEqual({
      title: 'Agent Rule flagged: agent=coder',
      body: 'Names missing Agent "coder", missing skill "legacy", which no Kit provides.',
      link: '/loops/-/agents'
    })
    expect(
      renderNotification({
        kind: 'agent_rule_flagged',
        subject: { kind: 'agent_rule', id: 'rule-1' },
        payload: { cause: 'agent=coder', reason: 'skill_missing: legacy' }
      }).body
    ).toBe('Names missing skill "legacy", which no Kit provides.')
    expect(
      renderNotification({
        kind: 'agent_rule_flagged',
        subject: { kind: 'agent_rule', id: 'rule-1' },
        payload: {}
      }).body
    ).toBe('An Agent Rule names an Agent or skill your Kits no longer provide.')
  })
})

describe('notificationPreferenceOf', () => {
  test('groups each kind under a Workspace preference', () => {
    expect(
      Object.fromEntries(
        (['question_waiting', 'run_failed', 'drift_unresolved', 'run_finished'] as const).map(kind => [
          kind,
          notificationPreferenceOf(kind)
        ])
      )
    ).toEqual({
      question_waiting: 'decisionsRequiringAttention',
      run_failed: 'decisionsRequiringAttention',
      drift_unresolved: 'decisionsRequiringAttention',
      run_finished: 'workReadyForReview'
    })
  })
})

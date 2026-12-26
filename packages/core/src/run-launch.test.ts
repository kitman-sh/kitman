import { describe, expect, test } from 'vitest'
import {
  changeRequestNumbersIn,
  declaresInputField,
  inferLaunch,
  pastChangeRequestReferences,
  requiresInputField,
  type LaunchCandidates
} from './run-launch'

const helloInput = {
  type: 'object',
  properties: { name: { type: 'string' }, napSeconds: { type: 'number' } },
  required: ['name']
}

const buildInput = {
  type: 'object',
  properties: {
    taskId: { type: 'string' },
    repoBindingId: { type: 'string' },
    branch: { type: 'string' },
    changeRequestId: { type: 'string' },
    outcome: { type: 'string' },
    words: { type: 'string' }
  },
  required: ['taskId', 'repoBindingId', 'branch']
}

const candidates: LaunchCandidates = {
  repositories: [
    { repoBindingId: 'binding-web', teamId: 'team-web', repositoryUrl: 'https://gitlab.com/acme/web.git' },
    { repoBindingId: 'binding-api', teamId: 'team-api', repositoryUrl: 'https://gitlab.com/acme/api' }
  ],
  changeRequests: [
    { id: 'cr-7', repoBindingId: 'binding-api', number: 7, sourceBranch: 'eng-142-fix-login' },
    { id: 'cr-9', repoBindingId: 'binding-web', number: 9, sourceBranch: 'docs/readme' }
  ]
}

describe('inferLaunch', () => {
  test('infers the Team, repository, branch, open ChangeRequest, tracker Task and Outcome from a checkout', () => {
    expect(
      inferLaunch({
        context: {
          remoteUrl: 'git@gitlab.com:acme/api.git',
          branch: 'eng-142-fix-login',
          words: 'fix the login redirect'
        },
        loop: { input: buildInput },
        candidates
      })
    ).toEqual({
      teamId: 'team-api',
      repoBindingId: 'binding-api',
      branch: 'eng-142-fix-login',
      changeRequestId: 'cr-7',
      trackerKeys: ['ENG-142'],
      task: { kind: 'tracker', key: 'ENG-142' },
      outcome: 'bug',
      input: {
        repoBindingId: 'binding-api',
        branch: 'eng-142-fix-login',
        changeRequestId: 'cr-7',
        outcome: 'bug',
        words: 'fix the login redirect'
      },
      missing: []
    })
  })

  test("leaves a Loop that does not write on its base branch, rather than the checkout's", () => {
    const launch = inferLaunch({
      context: { repoBindingId: 'binding-api', branch: 'feature/KIT-1' },
      loop: { input: { type: 'object', properties: { branch: { type: 'string' } } }, writes: false },
      candidates
    })

    expect(launch.branch).toBe('feature/KIT-1')
    expect(launch.input).not.toHaveProperty('branch')
  })

  test('makes a Task from words, and the words fill the one required text field', () => {
    const launch = inferLaunch({
      context: { teamId: 'team-web', words: 'x' },
      loop: { input: helloInput },
      candidates
    })

    expect(launch).toMatchObject({
      teamId: 'team-web',
      task: { kind: 'words', words: 'x' },
      input: { name: 'x' },
      missing: []
    })
  })

  test('finds tracker keys in the words, and a `!` reference picks the ChangeRequest', () => {
    expect(
      inferLaunch({
        context: { remoteUrl: 'https://gitlab.com/acme/web', words: 'review !9 for PLAT-3' },
        loop: { input: buildInput, outcome: 'feature' },
        candidates
      })
    ).toMatchObject({
      teamId: 'team-web',
      changeRequestId: 'cr-9',
      trackerKeys: ['PLAT-3'],
      task: { kind: 'tracker', key: 'PLAT-3' },
      outcome: 'feature'
    })
  })

  test('words that only name a ChangeRequest make no Task', () => {
    const launch = inferLaunch({
      context: { remoteUrl: 'https://gitlab.com/acme/web', words: ' !9 ' },
      loop: { input: buildInput },
      candidates
    })

    expect(launch).toMatchObject({ changeRequestId: 'cr-9', trackerKeys: [] })
    expect(launch).not.toHaveProperty('task')
    expect(launch.missing).toContain('taskId')
  })

  test('a required taskCriteria is not missing: Kitman sets it at admission', () => {
    const launch = inferLaunch({
      context: { remoteUrl: 'https://gitlab.com/acme/web', words: 'PLAT-3' },
      loop: {
        input: {
          type: 'object',
          properties: { taskId: { type: 'string' }, taskCriteria: { type: 'array', items: { type: 'string' } } },
          required: ['taskId', 'taskCriteria']
        }
      },
      candidates
    })

    expect(launch.missing).toEqual([])
  })

  test('plain words name no Task: a key in them is text, and they make the Task', () => {
    expect(
      inferLaunch({
        context: { remoteUrl: 'https://gitlab.com/acme/web', words: 'Retry like PLAT-3 does', plainWords: true },
        loop: { input: buildInput, outcome: 'feature' },
        candidates
      })
    ).toMatchObject({ trackerKeys: [], task: { kind: 'words', words: 'Retry like PLAT-3 does' } })
  })

  test('a launch for a Project takes no Task from its words, and keeps the keys they name', () => {
    const planInput = {
      type: 'object',
      properties: { words: { type: 'string' }, projectId: { type: 'string' } },
      required: ['words']
    }

    const keyed = inferLaunch({
      context: { words: 'Plan KIT-46..KIT-50 for the release' },
      loop: { input: planInput },
      given: { projectId: 'project-1' },
      candidates
    })

    const unkeyed = inferLaunch({
      context: { words: 'Plan the release' },
      loop: { input: planInput },
      given: { projectId: 'project-1' },
      candidates
    })

    expect(keyed).toMatchObject({ trackerKeys: ['KIT-46', 'KIT-50'], missing: [] })
    expect(keyed).not.toHaveProperty('task')
    expect(unkeyed).not.toHaveProperty('task')
    expect(unkeyed.input).toEqual({ words: 'Plan the release', projectId: 'project-1' })
  })

  test('a chosen repository stands in for the git remote, as the web form gives it', () => {
    expect(
      inferLaunch({
        context: { repoBindingId: 'binding-api', branch: 'eng-142-fix-login' },
        loop: { input: buildInput },
        candidates
      })
    ).toMatchObject({ teamId: 'team-api', repoBindingId: 'binding-api', changeRequestId: 'cr-7' })
  })

  test('the given Input wins over what was inferred', () => {
    expect(
      inferLaunch({
        context: { teamId: 'team-web', words: 'x' },
        loop: { input: helloInput },
        given: { name: 'Ada', napSeconds: 0 },
        candidates
      }).input
    ).toEqual({ name: 'Ada', napSeconds: 0 })
  })

  test('names every required input when nothing can be inferred', () => {
    expect(inferLaunch({ context: {}, loop: { input: buildInput }, candidates })).toEqual({
      trackerKeys: [],
      input: {},
      missing: ['taskId', 'repoBindingId', 'branch']
    })
  })

  test('fills mergedChangeRequestId from the merged ChangeRequest a `!N` names in the repository, and makes no Task', () => {
    const backportInput = {
      type: 'object',
      properties: { mergedChangeRequestId: { type: 'string' }, branch: { type: 'string' } },
      required: ['mergedChangeRequestId', 'branch']
    }

    const withMerged: LaunchCandidates = {
      ...candidates,
      mergedChangeRequests: [
        { id: 'cr-web-123', repoBindingId: 'binding-web', number: 123 },
        { id: 'cr-api-123', repoBindingId: 'binding-api', number: 123 }
      ]
    }

    const launch = inferLaunch({
      context: { remoteUrl: 'https://gitlab.com/acme/api.git', words: '!123' },
      loop: { input: backportInput },
      candidates: withMerged,
      given: { branch: 'release/1.x' }
    })

    expect(launch).toMatchObject({
      repoBindingId: 'binding-api',
      input: { mergedChangeRequestId: 'cr-api-123', branch: 'release/1.x' },
      missing: []
    })
    expect(launch.task).toBeUndefined()

    const unmatched = inferLaunch({
      context: { remoteUrl: 'https://gitlab.com/acme/api.git', words: '!124' },
      loop: { input: backportInput },
      candidates: withMerged,
      given: { branch: 'release/1.x' }
    })

    expect(unmatched.missing).toEqual(['mergedChangeRequestId'])

    const nowhere = inferLaunch({
      context: { words: '!123' },
      loop: { input: backportInput },
      candidates: withMerged,
      given: { branch: 'release/1.x' }
    })

    expect(nowhere.input).not.toHaveProperty('mergedChangeRequestId')
    expect(nowhere.missing).toEqual(['mergedChangeRequestId'])

    expect(
      inferLaunch({
        context: { remoteUrl: 'https://gitlab.com/acme/api.git', words: '!123' },
        loop: { input: buildInput },
        candidates: withMerged
      }).input
    ).not.toHaveProperty('mergedChangeRequestId')
  })

  describe("a Task's open ChangeRequests", () => {
    const conductorInput = {
      type: 'object',
      properties: { taskId: { type: 'string' }, changeRequestId: { type: 'string' } },
      required: ['changeRequestId']
    }

    const first = {
      id: 'cr-1',
      title: 'First',
      url: 'https://gitlab.com/acme/api/-/merge_requests/1',
      repoBindingId: 'binding-api'
    }

    const second = {
      id: 'cr-2',
      title: 'Second',
      url: 'https://gitlab.com/acme/api/-/merge_requests/2',
      repoBindingId: 'binding-api'
    }

    test('fill a required changeRequestId from the only one', () => {
      expect(
        inferLaunch({ context: {}, loop: { input: conductorInput }, candidates, taskChangeRequests: [first] })
      ).toMatchObject({ changeRequestId: 'cr-1', input: { changeRequestId: 'cr-1' }, missing: [] })
    })

    test("work in the only one's repository, not the checkout's", () => {
      expect(
        inferLaunch({
          context: { repoBindingId: 'binding-web' },
          loop: { input: conductorInput },
          candidates,
          taskChangeRequests: [first]
        })
      ).toMatchObject({ teamId: 'team-web', repoBindingId: 'binding-api', changeRequestId: 'cr-1' })
    })

    test('leave the field missing and offer the choices when there are several', () => {
      const launch = inferLaunch({
        context: {},
        loop: { input: conductorInput },
        candidates,
        taskChangeRequests: [first, second]
      })

      expect(launch).toMatchObject({ changeRequestChoices: [first, second], missing: ['changeRequestId'] })
      expect(launch).not.toHaveProperty('changeRequestId')
    })

    test('offer the choices when the launch has words, rather than filling the field with them', () => {
      const launch = inferLaunch({
        context: { words: 'ENG-142' },
        loop: { input: conductorInput },
        candidates,
        taskChangeRequests: [first, second]
      })

      expect(launch).toMatchObject({ changeRequestChoices: [first, second], missing: ['changeRequestId'] })
      expect(launch.input).not.toHaveProperty('changeRequestId')
    })

    test('leave the field missing when the words fill no ChangeRequest', () => {
      const launch = inferLaunch({ context: { words: 'ENG-142' }, loop: { input: conductorInput }, candidates })

      expect(launch).toMatchObject({ input: {}, missing: ['changeRequestId'] })
    })

    test("not swap a !N that matches no open ChangeRequest for the Task's", () => {
      for (const words of ['!99', 'ENG-142 !99 please']) {
        const launch = inferLaunch({
          context: { remoteUrl: 'https://gitlab.com/acme/api', words },
          loop: { input: conductorInput },
          candidates,
          taskChangeRequests: [first]
        })

        expect(launch).toMatchObject({ input: {}, missing: ['changeRequestId'] })
        expect(launch).not.toHaveProperty('changeRequestId')
      }
    })

    test('leave an optional changeRequestId empty', () => {
      const launch = inferLaunch({
        context: {},
        loop: { input: buildInput },
        candidates,
        taskChangeRequests: [first]
      })

      expect(launch.input).not.toHaveProperty('changeRequestId')
      expect(launch).not.toHaveProperty('changeRequestChoices')
    })

    test('give way to the ChangeRequest the launch points at', () => {
      expect(
        inferLaunch({
          context: { remoteUrl: 'https://gitlab.com/acme/api', branch: 'eng-142-fix-login' },
          loop: { input: conductorInput },
          candidates,
          taskChangeRequests: [first, second]
        })
      ).toMatchObject({ changeRequestId: 'cr-7', input: { changeRequestId: 'cr-7' }, missing: [] })
    })

    test('give way to the given Input', () => {
      const launch = inferLaunch({
        context: {},
        loop: { input: conductorInput },
        candidates,
        taskChangeRequests: [first, second],
        given: { changeRequestId: 'cr-2' }
      })

      expect(launch).toMatchObject({ input: { changeRequestId: 'cr-2' }, missing: [] })
      expect(launch).not.toHaveProperty('changeRequestChoices')
    })
  })

  test('reads a schema behind a $ref', () => {
    expect(
      inferLaunch({
        context: { words: 'x' },
        loop: { input: { $ref: '#/$defs/Hello', $defs: { Hello: helloInput } } },
        candidates
      })
    ).toMatchObject({ input: { name: 'x' }, missing: [] })
  })
})

describe('ChangeRequest references in words', () => {
  test.each([
    ['!123', ['123'], ''],
    ['!12 broke sign-in, see !3', ['12', '3'], 'broke sign-in, see'],
    ['revert!4 and #5', [], 'revert!4 and #5'],
    ['', [], '']
  ])('%j names %j and says %j past them', (words, numbers, rest) => {
    expect(changeRequestNumbersIn(words)).toEqual(numbers)
    expect(pastChangeRequestReferences(words)).toBe(rest)
  })
})

describe('declaresInputField and requiresInputField', () => {
  const criteria = { type: 'array', items: { type: 'string' } }

  const tagged = (tag: string, required: readonly string[]) => ({
    type: 'object',
    properties: { _tag: { type: 'string', enum: [tag] }, words: { type: 'string' }, taskCriteria: criteria },
    required: ['_tag', ...required]
  })

  test('reads a union of structs, one of them behind a $ref', () => {
    const union = {
      anyOf: [{ $ref: '#/$defs/Input' }, tagged('B', ['taskCriteria'])],
      $defs: { Input: tagged('A', []) }
    }

    expect(declaresInputField(union, 'taskCriteria')).toBe(true)
    expect(declaresInputField(union, 'deliveredBy')).toBe(false)
    expect(requiresInputField(union, 'taskCriteria')).toBe(false)
    expect(requiresInputField({ ...union, $defs: { Input: tagged('A', ['taskCriteria']) } }, 'taskCriteria')).toBe(true)
  })

  test('reads a struct inline, behind a $ref and within allOf', () => {
    expect(requiresInputField(tagged('A', ['taskCriteria']), 'taskCriteria')).toBe(true)
    expect(requiresInputField({ $ref: '#/$defs/Input', $defs: { Input: tagged('A', []) } }, 'taskCriteria')).toBe(false)
    expect(declaresInputField({ allOf: [tagged('A', [])] }, 'taskCriteria')).toBe(true)
    expect(declaresInputField({ $ref: '#/$defs/Input', $defs: { Input: { $ref: '#/$defs/Input' } } }, 'words')).toBe(
      false
    )
  })
})

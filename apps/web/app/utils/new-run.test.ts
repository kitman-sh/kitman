import { describe, expect, test } from 'vitest'
import { defaultRunTeam, firstTeam, loopOption, newRunStart, newRunPlaceholder } from './new-run'

const base = { workspaceId: 'workspace-1', loop: 'build', teamId: 'team-web' }

describe('New run from words', () => {
  test('words that begin with a Task key start the Run on that Task', () => {
    expect(newRunStart({ ...base, words: 'PLA-142 retry the webhook deliveries' })).toEqual({
      ok: true,
      start: {
        workspaceId: 'workspace-1',
        loop: 'build',
        task: 'PLA-142',
        words: 'retry the webhook deliveries',
        plainWords: true
      }
    })
    expect(newRunStart({ ...base, words: '  PLA-142  ' })).toEqual({
      ok: true,
      start: { workspaceId: 'workspace-1', loop: 'build', task: 'PLA-142' }
    })
  })

  test('a key later in the words, or a second key, is plain text, and the Task is filed in the chosen Team', () => {
    expect(newRunStart({ ...base, words: 'Retry deliveries like PLA-142 did' })).toEqual({
      ok: true,
      start: {
        workspaceId: 'workspace-1',
        loop: 'build',
        words: 'Retry deliveries like PLA-142 did',
        plainWords: true,
        teamId: 'team-web'
      }
    })
    expect(newRunStart({ ...base, words: 'PLA-142 then PLA-143' })).toMatchObject({
      ok: true,
      start: { task: 'PLA-142', words: 'then PLA-143', plainWords: true }
    })
    expect(newRunStart({ ...base, words: 'pla-142 lower case is no key' })).toMatchObject({
      ok: true,
      start: { teamId: 'team-web', plainWords: true }
    })
  })

  test("the Team is the person's first Team, else the first one listed", () => {
    expect(
      firstTeam([
        { id: 'team-ops', isMember: false },
        { id: 'team-web', isMember: true },
        { id: 'team-pla', isMember: true }
      ])
    ).toBe('team-web')
    expect(firstTeam([{ id: 'team-ops', isMember: false }])).toBe('team-ops')
    expect(firstTeam([])).toBeUndefined()
  })

  test('empty words, or no Loop, are refused on their field', () => {
    expect(newRunStart({ ...base, words: '   ' })).toEqual({
      ok: false,
      errors: { words: 'Say what the Run should do' }
    })
    expect(newRunStart({ ...base, loop: '', words: 'Retry deliveries' })).toEqual({
      ok: false,
      errors: { loop: 'Choose a Loop to run' }
    })
  })

  test("the Team is the open page's, else the last one used, else the person's first", () => {
    const teams = [
      { id: 'team-infra', isMember: true },
      { id: 'team-pil', isMember: true }
    ]

    expect(defaultRunTeam({ pageTeamId: 'team-pil', lastTeamId: 'team-infra', teams })).toBe('team-pil')
    expect(defaultRunTeam({ pageTeamId: undefined, lastTeamId: 'team-pil', teams })).toBe('team-pil')
    expect(defaultRunTeam({ pageTeamId: undefined, lastTeamId: 'team-gone', teams })).toBe('team-infra')
    expect(defaultRunTeam({ pageTeamId: undefined, lastTeamId: undefined, teams })).toBe('team-infra')
  })

  test('the placeholder names a Task key of the chosen Team, and none when there is no Team', () => {
    expect(newRunPlaceholder('PIL')).toBe(
      'e.g. Make webhook retries visible on the Task timeline. Or name a Task: PIL-142'
    )
    expect(newRunPlaceholder(undefined)).toBe('e.g. Make webhook retries visible on the Task timeline.')
  })

  test('a Loop option shows its description, else where it comes from', () => {
    expect(loopOption({ id: 'build', title: 'Build', description: 'Builds a Task.', kit: 'se' })).toEqual({
      label: 'Build',
      value: 'build',
      description: 'Builds a Task.'
    })
    expect(loopOption({ id: 'mine', title: 'Mine', kit: 'my-kit' })).toEqual({
      label: 'Mine',
      value: 'mine',
      description: 'From the my-kit Kit'
    })
  })
})

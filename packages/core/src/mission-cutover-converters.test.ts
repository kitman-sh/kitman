import { describe, expect, it } from 'vitest'
import {
  toMissionInputDefault,
  toMissionInputSources,
  toMissionLoopSlug,
  toMissionReleaseNames,
  toMissionRunContext,
  toMissionValue,
  toMissionWaitAlternatives
} from './mission-cutover-converters'

const twice = <Value>(convert: (value: Value) => Value, value: Value) => convert(convert(value))

describe('Mission cutover converters', () => {
  it('converts a populated Run Context, and leaves a converted one unchanged', () => {
    const context = {
      project: { id: 'launch', name: '1.0.0 - Launch' },
      team: { id: 'core', key: 'COR', delivery: 'gated' },
      baseBranch: { branch: 'release/1.0', layer: 'project' },
      startedBy: { kind: 'person', userId: 'ada', attended: true },
      releaseTrigger: { trigger: 'project', layer: 'team' }
    }

    const converted = {
      mission: { id: 'launch', name: '1.0.0 - Launch' },
      team: { id: 'core', key: 'COR', delivery: 'gated' },
      baseBranch: { branch: 'release/1.0', layer: 'mission' },
      startedBy: { kind: 'person', userId: 'ada', attended: true },
      releaseTrigger: { trigger: 'mission', layer: 'team' }
    }

    expect(toMissionRunContext(context)).toEqual(converted)
    expect(toMissionRunContext(converted)).toEqual(converted)
    expect(twice(toMissionRunContext, context)).toEqual(converted)
  })

  it("converts a Run Context's merge fallback and the release.due that started it", () => {
    const context = {
      project: { id: 'launch' },
      startedBy: {
        kind: 'event',
        eventId: 'due',
        type: 'release.due',
        whenClause: 'project',
        payload: { projectId: 'launch', closesProject: true, releaseScope: { kind: 'project', projectId: 'launch' } },
        attended: false
      },
      releaseTrigger: { trigger: 'project', layer: 'project', fallback: { trigger: 'merge', reason: 'no_project' } }
    }

    const converted = {
      mission: { id: 'launch' },
      startedBy: {
        kind: 'event',
        eventId: 'due',
        type: 'release.due',
        whenClause: 'mission',
        payload: { missionId: 'launch', closesMission: true, releaseScope: { kind: 'mission', missionId: 'launch' } },
        attended: false
      },
      releaseTrigger: { trigger: 'mission', layer: 'mission', fallback: { trigger: 'merge', reason: 'no_mission' } }
    }

    expect(toMissionRunContext(context)).toEqual(converted)
    expect(toMissionRunContext(converted)).toEqual(converted)

    const otherEvent = { kind: 'event', eventId: 'e', type: 'task.done', payload: { projectId: 'p' }, attended: false }

    expect(toMissionRunContext({ startedBy: otherEvent }).startedBy).toEqual(otherEvent)
  })

  it("converts a Run's input layers, and leaves converted ones unchanged", () => {
    const sources = [
      { field: 'audience', layer: 'project', when: 'project' },
      { field: 'tone', layer: 'team' },
      { field: 'length', layer: 'schema' }
    ]

    const converted = [
      { field: 'audience', layer: 'mission', when: 'mission' },
      { field: 'tone', layer: 'team' },
      { field: 'length', layer: 'schema' }
    ]

    expect(toMissionInputSources(sources)).toEqual(converted)
    expect(toMissionInputSources(converted)).toEqual(converted)
  })

  it('converts Input Defaults with a project layer and When Clause, and a When Clause switch off for project-update', () => {
    const defaults = {
      missionId: 'launch',
      teamId: null,
      loopSlug: 'project-update',
      whenClause: 'project',
      off: false
    }

    const switchOff = { missionId: null, teamId: 'core', loopSlug: 'project-update', whenClause: 'project', off: true }
    const loopWide = { missionId: null, teamId: 'core', loopSlug: 'build', whenClause: null, off: false }

    expect(toMissionInputDefault(defaults)).toEqual({ ...defaults, loopSlug: 'mission-update', whenClause: 'mission' })
    expect(toMissionInputDefault(switchOff)).toEqual({
      ...switchOff,
      loopSlug: 'mission-update',
      whenClause: 'mission',
      off: true
    })
    expect(toMissionInputDefault(loopWide)).toEqual(loopWide)
    expect(twice(toMissionInputDefault, switchOff)).toEqual(toMissionInputDefault(switchOff))
  })

  it('converts Loop bindings by slug and leaves other slugs as they are', () => {
    expect(toMissionLoopSlug('project-update')).toBe('mission-update')
    expect(toMissionLoopSlug('mission-update')).toBe('mission-update')
    expect(toMissionLoopSlug('build')).toBe('build')
  })

  it("converts a Team release trigger of project and a Run's trigger layer", () => {
    expect(toMissionValue('project')).toBe('mission')
    expect(toMissionValue('mission')).toBe('mission')
    expect(['merge', 'milestone', 'manual', 'team', 'workspace', 'run'].map(toMissionValue)).toEqual([
      'merge',
      'milestone',
      'manual',
      'team',
      'workspace',
      'run'
    ])
  })

  it('converts a release.due payload with its open wait, and leaves converted ones unchanged', () => {
    const payload = {
      projectId: 'launch',
      projectName: '1.0.0 - Launch',
      closesProject: true,
      milestoneId: 'beta',
      releaseScope: { kind: 'project', projectId: 'launch', projectName: '1.0.0 - Launch', tasks: [] }
    }

    const converted = {
      missionId: 'launch',
      missionName: '1.0.0 - Launch',
      closesMission: true,
      milestoneId: 'beta',
      releaseScope: { kind: 'mission', missionId: 'launch', missionName: '1.0.0 - Launch', tasks: [] }
    }

    expect(toMissionReleaseNames(payload)).toEqual(converted)
    expect(toMissionReleaseNames(converted)).toEqual(converted)

    const filter = { projectId: 'launch', closesProject: true }
    const alternatives = [{ event: 'release.due', filter }, { event: 'task.done' }]

    expect(toMissionReleaseNames(filter)).toEqual({ missionId: 'launch', closesMission: true })
    expect(toMissionWaitAlternatives(alternatives)).toEqual([
      { event: 'release.due', filter: { missionId: 'launch', closesMission: true } },
      { event: 'task.done' }
    ])
    expect(toMissionWaitAlternatives(toMissionWaitAlternatives(alternatives))).toEqual(
      toMissionWaitAlternatives(alternatives)
    )
  })

  it("converts a release.due payload's releaseWhen", () => {
    const payload = {
      projectId: 'launch',
      releaseWhen: { trigger: 'project', layer: 'project', fallback: { trigger: 'merge', reason: 'no_project' } },
      repositories: [{ repoBindingId: 'r1', releaseScope: { kind: 'project', projectId: 'launch' } }]
    }

    const converted = {
      missionId: 'launch',
      releaseWhen: { trigger: 'mission', layer: 'mission', fallback: { trigger: 'merge', reason: 'no_mission' } },
      repositories: [{ repoBindingId: 'r1', releaseScope: { kind: 'mission', missionId: 'launch' } }]
    }

    expect(toMissionReleaseNames(payload)).toEqual(converted)
    expect(toMissionReleaseNames(converted)).toEqual(converted)
  })

  it('converts wait filters that name release.due fields by dotted path or by scope kind alone', () => {
    const filters = [
      { 'releaseScope.projectId': 'launch', 'releaseScope.projectName': ['Launch', 'Beta'] },
      { 'releaseScope.kind': ['project', 'milestone'] },
      { releaseScope: { kind: 'project' } },
      { 'repositories.releaseScope.kind': 'project', 'releaseWhen.trigger': 'project' },
      { 'releaseWhen.fallback.reason': 'no_project' }
    ]

    const converted = [
      { 'releaseScope.missionId': 'launch', 'releaseScope.missionName': ['Launch', 'Beta'] },
      { 'releaseScope.kind': ['mission', 'milestone'] },
      { releaseScope: { kind: 'mission' } },
      { 'repositories.releaseScope.kind': 'mission', 'releaseWhen.trigger': 'mission' },
      { 'releaseWhen.fallback.reason': 'no_mission' }
    ]

    expect(filters.map(toMissionReleaseNames)).toEqual(converted)
    expect(converted.map(toMissionReleaseNames)).toEqual(converted)
    expect(toMissionReleaseNames({ kind: 'project', taskId: 't' })).toEqual({ kind: 'project', taskId: 't' })
  })

  it('converts a Release scope at the top level, alone or in an array', () => {
    const scope = { kind: 'project', projectId: 'launch', projectName: 'Launch' }
    const converted = { kind: 'mission', missionId: 'launch', missionName: 'Launch' }

    expect(toMissionReleaseNames(scope)).toEqual(converted)
    expect(toMissionReleaseNames([scope])).toEqual([converted])
    expect(toMissionReleaseNames(converted)).toEqual(converted)
    expect(toMissionReleaseNames({ kind: 'milestone', projectId: 'launch' })).toEqual({
      kind: 'milestone',
      missionId: 'launch'
    })
  })

  it("converts a Release Run's releaseScope in its Input and Output, and leaves a milestone scope's kind", () => {
    const input = {
      releaseScope: {
        kind: 'project',
        projectId: 'launch',
        projectName: 'Launch',
        plannedVersion: '1.0.0',
        tasks: [{ id: 't1', key: 'COR-1', title: 'Ship' }]
      }
    }

    const output = { shipped: { kind: 'milestone', projectId: 'launch', milestoneId: 'beta', taskIds: ['t1'] } }

    const convertedInput = {
      releaseScope: {
        kind: 'mission',
        missionId: 'launch',
        missionName: 'Launch',
        plannedVersion: '1.0.0',
        tasks: [{ id: 't1', key: 'COR-1', title: 'Ship' }]
      }
    }

    expect(toMissionReleaseNames(input)).toEqual(convertedInput)
    expect(toMissionReleaseNames(convertedInput)).toEqual(convertedInput)
    expect(toMissionReleaseNames(output)).toEqual({
      shipped: { kind: 'milestone', missionId: 'launch', milestoneId: 'beta', taskIds: ['t1'] }
    })
  })
})

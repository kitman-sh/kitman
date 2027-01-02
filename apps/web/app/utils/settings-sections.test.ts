import { describe, expect, test } from 'vitest'
import { settingsGroups, settingsSection } from './settings-sections'

const sections = settingsGroups.flatMap(group => group.sections)

describe('Settings sections', () => {
  test('come in two groups, in the order the design shows them', () => {
    expect(settingsGroups.map(group => [group.label, group.sections.map(section => section.label)])).toEqual([
      ['Account', ['Profile', 'Notifications', 'Preferences', 'Harness sync']],
      [
        'Workspace',
        [
          'General',
          'Members',
          'Teams',
          'Task Types and templates',
          'Labels',
          'Forges',
          'Connections',
          'Secrets',
          'Claims',
          'Storage',
          'Kits and deploys',
          'Model routing',
          'Finding related work',
          'Delivery and releases',
          'Agent boundaries',
          'Transcripts and data',
          'Kitman Feedback',
          'Audit log'
        ]
      ]
    ])
  })

  test('each opens at a URL of its own, which leads back to it', () => {
    expect(new Set(sections.map(section => section.to)).size).toBe(sections.length)

    for (const section of sections) {
      const [, settings, param, ...rest] = section.to.split('/')

      expect([settings, rest]).toEqual(['settings', []])
      expect(settingsSection(param)).toBe(section)
    }

    expect(settingsSection('audit').label).toBe('Audit log')
  })

  test('falls back to Profile for Settings itself and for a section that does not exist', () => {
    expect(settingsSection(undefined).label).toBe('Profile')
    expect(settingsSection('approvals').label).toBe('Profile')
    expect(settingsSection('').label).toBe('Profile')
  })
})

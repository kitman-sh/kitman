import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const source = (name: string) => readFileSync(new URL(`./${name}.vue`, import.meta.url), 'utf8')

describe('Team settings', () => {
  test('sets one content width for every tab', () => {
    expect(source('TeamSettings')).toMatch(/<div class="max-w-3xl">\s*<TeamGeneralSettings/)
  })

  test.each(['TeamGeneralSettings', 'TeamMembers', 'TeamWorkflow', 'TeamTriageSettings'])(
    '%s sets no width of its own',
    tab => {
      expect(source(tab)).not.toMatch(/\bmax-w-/)
    }
  )
})

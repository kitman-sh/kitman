import { describe, expect, it } from 'bun:test'
import config from '../kitman.config'

describe("the Kit's setup", () => {
  const skills = (config.setup?.skills ?? []).map(skill => skill.name)

  it('names each skill once', () => {
    expect(skills.filter((name, index) => skills.indexOf(name) !== index)).toEqual([])
  })

  it('carries every skill its Agents name', () => {
    const named = Object.values(config.agents ?? {}).flatMap(agent => agent.skills ?? [])

    expect(named.filter(name => !skills.includes(name))).toEqual([])
  })

  it("leaves the kitman skill to the platform, and Matt Pocock's skills win where Addy Osmani's overlap", () => {
    expect(skills).not.toContain('kitman')

    for (const dropped of ['test-driven-development', 'debugging-and-error-recovery', 'planning-and-task-breakdown'])
      expect(skills).not.toContain(dropped)

    expect(skills).toEqual(expect.arrayContaining(['tdd', 'diagnosing-bugs', 'code-review', 'code-review-and-quality']))
  })
})

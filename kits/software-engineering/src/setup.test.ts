import { describe, expect, it } from 'bun:test'
import { onboardingTask } from '@kitman/core/repository-onboarding'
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

  it('ships the onboard-repository skill the onboarding Task tells Build to load', async () => {
    const onboarding = config.setup?.skills?.find(skill => skill.name === 'onboard-repository')

    expect(onboarding?.source).toEqual({ kind: 'local_path', path: 'skills/onboard-repository' })

    const skill = await Bun.file(new URL('../skills/onboard-repository/SKILL.md', import.meta.url)).text()

    expect(skill).toStartWith('---\nname: onboard-repository\n')
    expect(onboardingTask({ owner: 'acme', name: 'api' }).description).toContain(
      "skills({ name: 'onboard-repository' })"
    )
  })

  it("has the onboard-repository skill name the checks it added in the Output's `checks` (KIT-1486)", async () => {
    const skill = await Bun.file(new URL('../skills/onboard-repository/SKILL.md', import.meta.url)).text()
    const report = skill.slice(skill.indexOf('## 5. Report'))

    expect(report).toContain("in the Output's `checks`")
  })
})

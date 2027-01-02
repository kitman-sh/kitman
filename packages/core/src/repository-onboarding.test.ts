import { describe, expect, it } from 'vitest'
import { onboardingTask } from './repository-onboarding'

describe('onboardingTask', () => {
  it('asks for a Surface and not for checks when checks resolve and a frontend is offered', () => {
    const task = onboardingTask(
      { owner: 'acme', name: 'platform' },
      {
        checksMissing: false,
        offerSurface: true,
        frontends: [{ directory: 'apps/web', kind: 'nuxt' }]
      }
    )

    expect(task.title).toBe('Make acme/platform ready for agents')
    expect(task.description).toContain('apps/web (nuxt)')
    expect(task.description).toContain('Surface')
    expect(task.description).toContain("skills({ name: 'onboard-repository' })")
    expect(task.description).not.toContain('resolves no checks')
    expect(task.description).not.toContain('lint, typecheck')
    expect(task.acceptanceCriteria.join('\n')).toContain('Question')
    expect(task.acceptanceCriteria.join('\n')).toContain('On no, write no surface')
    expect(task.acceptanceCriteria.join('\n')).not.toContain('kitman verify run')
  })

  it('asks for both checks and a Surface when checks are missing and a frontend is offered', () => {
    const task = onboardingTask(
      { owner: 'acme', name: 'platform' },
      {
        checksMissing: true,
        offerSurface: true,
        frontends: [{ directory: 'apps/web', kind: 'nuxt' }]
      }
    )

    expect(task.description).toContain('resolves no checks')
    expect(task.description).toContain('apps/web (nuxt)')
    expect(task.acceptanceCriteria.join('\n')).toContain('kitman verify run')
    expect(task.acceptanceCriteria.join('\n')).toContain('On no, write no surface')
  })

  it("asks nothing of a Build that a Step's agent has no tool for", () => {
    const task = onboardingTask({ owner: 'acme', name: 'platform' }, { offerSurface: true })

    expect([task.description, ...task.acceptanceCriteria].join('\n')).not.toContain('declineSurfaceOffer')
    expect(task.acceptanceCriteria).toContainEqual(expect.stringContaining('say in the Output'))
  })

  it('keeps the checks-only task when called without options', () => {
    const task = onboardingTask({ owner: 'acme', name: 'api' })

    expect(task.description).toContain('resolves no checks')
    expect(task.description).not.toContain('Surface')
    expect(task.acceptanceCriteria.join('\n')).toContain('kitman verify run')
  })
})

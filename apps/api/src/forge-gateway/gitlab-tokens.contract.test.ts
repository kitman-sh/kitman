import { describe, expect, it } from '@effect/vitest'
import recording from './recorded/gitlab-tokens.json' with { type: 'json' }

const exchanges = Object.values(recording).flat()

describe('the recorded calls of a GitLab token for one project', () => {
  it('hold no token', () => {
    const text = JSON.stringify(recording)

    expect(text).not.toMatch(/gl[a-z]+-[\w-]{8,}/)
    expect(text).not.toMatch(/[0-9a-f]{40,}/)
    expect(
      exchanges.flatMap(({ response }) => ('body' in response && 'token' in response.body ? [response.body.token] : []))
    ).toEqual(['redacted', 'redacted', 'redacted'])
  })

  it('make each token for one project and revoke it by its id', () => {
    for (const purpose of ['download', 'push', 'forge'] as const) {
      const [made] = recording[`make-${purpose}`]
      const [revoked] = recording[`revoke-${purpose}`]
      const [used] = recording[`${purpose}-used-after-revoke`]

      expect(made?.response.status).toBe(201)
      expect(made?.request.body.granular_scopes.map(scope => scope.project_ids)).toEqual([[1001]])
      expect(revoked?.request.url.endsWith(`/personal_access_tokens/${made?.response.body.id}`)).toBe(true)
      expect(revoked?.response.status).toBe(204)
      expect(used?.response.status).toBe(401)
    }
  })

  it('refuse what a token was not made for', () => {
    const refused = [
      'download-read-project-a',
      'forge-open-merge-request-a',
      'forge-read-project-b',
      'forge-create-issue-b',
      'forge-read-own-user',
      'forge-revoke-itself'
    ] as const

    for (const step of refused)
      expect(recording[step][0]?.response).toMatchObject({
        status: 403,
        body: { error: 'insufficient_granular_scope' }
      })
  })
})

import { toDate } from '@kitman/core/time'
import { describe, expect, it } from 'vitest'
import { publishedRelease } from './release-webhooks'

describe('publishedRelease', () => {
  it('reads a GitHub release published on the forge, with the branch it targets', () => {
    expect(
      publishedRelease('github', 'release', {
        action: 'published',
        release: {
          tag_name: 'v1.3.0-rc.1',
          name: 'v1.3.0-rc.1',
          body: '## Changes',
          html_url: 'https://github.com/acme/platform/releases/tag/v1.3.0-rc.1',
          target_commitish: 'main',
          prerelease: true,
          draft: false,
          published_at: '2026-11-20T10:00:00Z'
        },
        repository: { name: 'platform', owner: { login: 'acme' } }
      })
    ).toEqual({
      owner: 'acme',
      name: 'platform',
      tag: 'v1.3.0-rc.1',
      title: 'v1.3.0-rc.1',
      notes: '## Changes',
      url: 'https://github.com/acme/platform/releases/tag/v1.3.0-rc.1',
      branch: 'main',
      prerelease: true,
      publishedAt: toDate('2026-11-20T10:00:00Z')
    })
  })

  it('takes a GitHub target that is a commit as the revision, not a branch', () => {
    expect(
      publishedRelease('github', 'release', {
        action: 'published',
        release: { tag_name: '2.0.0', target_commitish: 'a'.repeat(40), prerelease: false, draft: false },
        repository: { name: 'platform', owner: { login: 'acme' } }
      })
    ).toMatchObject({ tag: '2.0.0', revision: 'a'.repeat(40), notes: '' })
  })

  it('reads a GitLab release created on the forge, with the commit it tags', () => {
    expect(
      publishedRelease('gitlab', 'Release Hook', {
        object_kind: 'release',
        action: 'create',
        tag: 'v1.3.0',
        name: 'Release 1.3.0',
        description: 'Notes',
        url: 'https://gitlab.com/acme/tools/platform/-/releases/v1.3.0',
        released_at: '2026-11-21 09:00:00 UTC',
        commit: { id: 'b'.repeat(40) },
        project: { path_with_namespace: 'acme/tools/platform' }
      })
    ).toEqual({
      owner: 'acme/tools',
      name: 'platform',
      tag: 'v1.3.0',
      title: 'Release 1.3.0',
      notes: 'Notes',
      url: 'https://gitlab.com/acme/tools/platform/-/releases/v1.3.0',
      revision: 'b'.repeat(40),
      publishedAt: toDate('2026-11-21T09:00:00Z')
    })
  })

  it('leaves out drafts, edits, deletions and other events', () => {
    const repository = { name: 'platform', owner: { login: 'acme' } }

    expect(
      publishedRelease('github', 'release', { action: 'created', release: { tag_name: 'v1', draft: true }, repository })
    ).toBeUndefined()
    expect(
      publishedRelease('github', 'release', { action: 'edited', release: { tag_name: 'v1' }, repository })
    ).toBeUndefined()
    expect(
      publishedRelease('gitlab', 'Release Hook', {
        object_kind: 'release',
        action: 'delete',
        tag: 'v1',
        project: { path_with_namespace: 'acme/platform' }
      })
    ).toBeUndefined()
    expect(publishedRelease('github', 'pull_request', { action: 'closed' })).toBeUndefined()
  })
})

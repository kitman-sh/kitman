import { describe, expect, it } from 'vitest'
import snapshot from '../content/releases.json'
import { publishedReleases } from './github-releases'
import {
  dayText,
  lowestPlace,
  mergeVersions,
  readableNotes,
  releaseFeed,
  releaseHighlights,
  releaseTitle,
  versionDays
} from './releases'

const notes = `One migration.

## Before you upgrade

- **Update your Runners.** They come second.

## Deploys

- **Fixed: a second deploy could start.** It no longer does. ([#35](https://example.com/35), KIT-1316)
- **Name the Runners** with \`kitman release targets\`. Version 0.171.0 cannot. ([#36](https://example.com/36))
- **Known limits:** none.

## Reviews

- **Two reviewers,** not one.

## For contributors

- **Tests are faster.**

<!-- kitman-effect:abc -->`

describe('releaseHighlights', () => {
  it('takes the sentence that says each change, and passes over what is not for everyone', () => {
    expect(releaseHighlights(notes)).toEqual([
      'Fixed: a second deploy could start.',
      'Name the Runners with `kitman release targets`.',
      'Two reviewers, not one.'
    ])
  })

  it('shows a little of every part rather than all of the first', () => {
    const part = (name: string) => `## ${name}\n\n- **${name} one.**\n- **${name} two.**\n- **${name} three.**\n`

    expect(releaseHighlights(`${part('A')}\n${part('B')}\n${part('C')}`)).toEqual([
      'A one.',
      'A two.',
      'B one.',
      'C one.'
    ])
  })

  it('has nothing to say of a release without changes for people', () => {
    expect(releaseHighlights('Nothing changes.\n\n## For contributors\n\n- **Tests wait.**')).toEqual([])
  })
})

describe('readableNotes', () => {
  it('leaves out hidden comments and task keys', () => {
    const readable = readableNotes(notes)

    expect(readable).not.toContain('kitman-effect')
    expect(readable).toContain('([#35](https://example.com/35))')
  })
})

describe('releaseTitle', () => {
  it('leaves out the version', () => {
    expect(releaseTitle('Kitman 0.172.0: choose which Runners deploy')).toBe('Choose which Runners deploy')
    expect(releaseTitle('0.172.0')).toBe('0.172.0')
  })
})

describe('publishedReleases', () => {
  it('leaves out drafts and prereleases', () => {
    const release = { tag_name: '1.0.0', name: null, body: null, published_at: '2026-12-26T23:59:00Z' }

    expect(
      publishedReleases([
        { ...release, draft: false, prerelease: false },
        { ...release, draft: true, prerelease: false },
        { ...release, draft: false, prerelease: true }
      ])
    ).toEqual([{ version: '1.0.0', day: '2026-12-26', name: '1.0.0', body: '' }])
  })
})

describe('mergeVersions', () => {
  it('adds the releases since the last snapshot, oldest first', () => {
    const known = [{ version: '1.0.0', day: '2026-12-01' }]

    const releases = [
      { version: '1.2.0', day: '2026-12-02' },
      { version: '1.1.0', day: '2026-12-02' },
      { version: '1.0.0', day: '2026-12-01' }
    ]

    expect(mergeVersions(known, releases).map(({ version }) => version)).toEqual(['1.0.0', '1.1.0', '1.2.0'])
  })
})

describe('the pile of versions', () => {
  it('has a day for each of the last days, with or without versions', () => {
    expect(
      versionDays(
        [
          { version: '1.0.0', day: '2026-11-30' },
          { version: '1.1.0', day: '2026-12-02' }
        ],
        3
      )
    ).toEqual([
      { day: '2026-11-30', versions: ['1.0.0'] },
      { day: '2026-12-01', versions: [] },
      { day: '2026-12-02', versions: ['1.1.0'] }
    ])
  })

  it('has room for Kitman where it is lowest', () => {
    expect(lowestPlace([5, 0, 0, 0, 7, 9], 3)).toEqual({ from: 1, height: 0 })
    expect(lowestPlace([5, 4, 6, 3, 2, 3], 3)).toEqual({ from: 3, height: 3 })
  })
})

describe('releaseFeed', () => {
  it('links each release, and escapes what the notes say', () => {
    const feed = releaseFeed(
      [{ version: '1.0.0', day: '2026-12-26', title: 'A & B', highlights: ['Use `<runner>`.'], notes: [] }],
      'https://kitman.sh'
    )

    expect(feed).toContain('<link href="https://kitman.sh/changelog#1.0.0"/>')
    expect(feed).toContain('<title>1.0.0: A &amp; B</title>')
    expect(feed).toContain('<summary>Use &lt;runner&gt;.</summary>')
  })
})

describe('the snapshot', () => {
  it('knows the day of every version it has notes for', () => {
    const versions = new Set(snapshot.versions.map(({ version }) => version))

    for (const release of snapshot.releases) expect(versions).toContain(release.version)
  })
})

describe('dayText', () => {
  it('is the same day everywhere', () => {
    expect(dayText('2026-12-26')).toBe('26 December')
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import snapshot from '../../content/releases.json'

const answer = [
  {
    tag_name: '9.0.0',
    name: 'Kitman 9.0.0: fetches faster',
    body: [
      '## Runs',
      '',
      '- **It is faster.** <img src=x onerror=alert(1)>',
      '- [Do not](javascript:alert(1)) ::script',
      '',
      '<script>alert(1)</script>'
    ].join('\n'),
    published_at: '2027-01-02T03:04:05Z',
    draft: false,
    prerelease: false
  }
]

const github = vi.fn<() => Promise<typeof answer>>()

/** The module keeps its last answer, so every test takes a fresh one. */
const fresh = async () => {
  vi.resetModules()

  return await import('./releases')
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('$fetch', github)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  github.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('readChangelog', () => {
  it('has the newest releases, and every version before them', async () => {
    github.mockResolvedValue(answer)
    const { readChangelog } = await fresh()
    const { versions, releases } = await readChangelog()

    expect(versions).toHaveLength(snapshot.versions.length + 1)
    expect(versions.at(-1)).toEqual({ version: '9.0.0', day: '2027-01-02' })
    expect(releases).toMatchObject([{ version: '9.0.0', title: 'Fetches faster', highlights: ['It is faster.'] }])
  })

  it('keeps HTML, components and script links in the notes as text', async () => {
    github.mockResolvedValue(answer)
    const { readChangelog } = await fresh()
    const [release] = (await readChangelog()).releases
    const nodes = JSON.stringify(release?.notes)

    expect(nodes).not.toMatch(/\["(?:img|script|a)"/u)
    expect(nodes).toContain('<script>alert(1)</script>')
  })

  it('asks GitHub once in ten minutes', async () => {
    github.mockResolvedValue(answer)
    const { readChangelog } = await fresh()
    await Promise.all([readChangelog(), readChangelog()])
    vi.advanceTimersByTime(9 * 60 * 1000)
    await readChangelog()
    expect(github).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(60 * 1000)
    await readChangelog()
    expect(github).toHaveBeenCalledTimes(2)
  })

  it('stays as it was when GitHub does not answer', async () => {
    github.mockResolvedValueOnce(answer).mockRejectedValue(new Error('rate limited'))
    const { readChangelog } = await fresh()
    await readChangelog()
    vi.advanceTimersByTime(10 * 60 * 1000)
    expect((await readChangelog()).releases[0]?.version).toBe('9.0.0')
    await readChangelog()
    expect(github).toHaveBeenCalledTimes(2)
  })

  it('has the snapshot when GitHub never answered', async () => {
    github.mockRejectedValue(new Error('no network'))
    const { readChangelog } = await fresh()
    const { versions, releases } = await readChangelog()

    expect(versions).toHaveLength(snapshot.versions.length)
    expect(releases[0]?.version).toBe(snapshot.releases[0]?.version)
  })
})

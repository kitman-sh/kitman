import { describe, expect, it } from 'vitest'
import { planExtraction } from './tar-extraction'

/** Entries of one byte each, so a step's range names the entries it covers. */
const plan = (...entries: readonly (readonly [path: string, type: string, link?: string])[]) =>
  planExtraction(
    entries.map(([path, type, link = ''], index) => ({ path, type, link, size: 0, start: index, end: index + 1 }))
  )

describe('planExtraction', () => {
  it('extracts files in one step and leaves links out of it', () => {
    expect(plan(['p/a', '0'], ['p/b', '0'], ['p/c', '1', 'p/a'], ['p/d', '0'])).toEqual({
      steps: [
        { kind: 'files', start: 0, end: 2 },
        { kind: 'hardlink', path: '/p/c', target: '/p/a' },
        { kind: 'files', start: 3, end: 4 }
      ]
    })
    expect(plan()).toEqual({ steps: [] })
  })

  it('makes a symlink that climbs after every other entry, and one that does not in its place', () => {
    expect(plan(['p/up', '2', 'x/../a'], ['p/down', '2', 'x'], ['p/a', '0'])).toEqual({
      steps: [
        { kind: 'symlink', path: '/p/down', target: 'x' },
        { kind: 'files', start: 2, end: 3 },
        { kind: 'symlink', path: '/p/up', target: 'x/../a' }
      ]
    })
  })

  it('lets a later entry replace a symlink', () => {
    expect(plan(['p/up', '2', '../p/a'], ['p/down', '2', 'x'], ['p/up', '0'], ['p/down/', '5'])).toEqual({
      steps: [
        { kind: 'symlink', path: '/p/down', target: 'x' },
        { kind: 'files', start: 2, end: 3 },
        { kind: 'remove', path: '/p/down' },
        { kind: 'files', start: 3, end: 4 }
      ]
    })
  })

  it('accepts a link that climbs from where a symlink really leads', () => {
    expect(plan(['p/deep', '2', 'x/y'], ['p/link', '2', 'deep/../../../p/a'])).toHaveProperty('steps')
  })

  it.each([
    ['an absolute target', 'p/link', [['p/link', '2', '/etc']]],
    ['a target above the directory', 'p/link', [['p/link', '2', '../../etc']]],
    ['a hardlink above the directory', 'p/link', [['p/link', '1', '../p/a']]],
    [
      'a target through another symlink',
      'p/link',
      [
        ['p/x/up', '2', '..'],
        ['p/link', '2', 'x/up/../..']
      ]
    ],
    [
      'a target that a later symlink moves out',
      'p/link',
      [
        ['p/link', '2', 'x/y/../../..'],
        ['p/x/y', '2', '..']
      ]
    ],
    [
      'a hardlinked symlink whose new directory is shallower',
      'link',
      [
        ['p/x/up', '2', '../../a'],
        ['link', '1', 'p/x/up']
      ]
    ]
  ] as const)('names the entry with %s', (_, escaping, entries) => {
    expect(plan(...entries)).toEqual({ escaping })
  })

  it('makes symlinks that lead to each other, but nothing through them', () => {
    const loop = [
      ['p/a', '2', 'b'],
      ['p/b', '2', 'a']
    ] as const

    expect(plan(...loop)).toHaveProperty('steps')
    expect(plan(...loop, ['p/a/c', '0'])).toMatchObject({ blocked: 'p/a/c' })
  })

  it('refuses an entry through more symlinks than the kernel follows', () => {
    const chain = Array.from(
      { length: 41 },
      (_, index) => [`p/${index}`, '2', index === 40 ? '.' : `${index + 1}`] as const
    )

    expect(plan(...chain, ['p/0/up', '2', '../../out'])).toEqual({
      blocked: 'p/0/up',
      reason: 'too many levels of symbolic links'
    })
  })

  it.each([
    ['a symlink', ['p/e', '2', '.']],
    ['a hardlinked symlink', ['p/e', '1', 'p/here']]
  ] as const)('refuses %s in place of a directory that holds a link', (_, replacement) => {
    for (const held of ['p/e/x', 'p/e/deep/x'])
      expect(plan(['p/here', '2', '.'], [held, '2', '../../victim'], replacement)).toMatchObject({ blocked: 'p/e' })
  })

  it('keeps a directory entry over a directory that holds a link', () => {
    expect(plan(['p/e/x', '2', '../a'], ['p/e/', '5'])).toHaveProperty('steps')
  })

  it('refuses a link in place of the extraction directory', () => {
    expect(plan(['./', '2', 'x'])).toMatchObject({ blocked: './' })
  })
})

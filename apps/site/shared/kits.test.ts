import * as Schema from 'effect/Schema'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import listed from '../content/kits.json'
import { Kit } from './kits'
import { loopGroupsOf, trickOf } from './loops'

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8')

const loops = loopGroupsOf(read('apps/web/content/docs/loops/index.md')).flatMap(group => group.loops)

/** The Loops the Kit's own config gives to `defineKit`. */
const kitLoops = /defineKit\(\{\s*loops: \[(?<loops>[^\]]+)\]/u
  .exec(read('kits/software-engineering/kitman.config.ts'))
  ?.groups?.loops?.split(',')
  .flatMap(name => (name.trim() === '' ? [] : [name.trim()]))

const Package = Schema.fromJsonString(Schema.Struct({ description: Schema.String }))

const saysOf = (name: string) => listed.find(kit => kit.name === name)?.says

describe('the Kits page', () => {
  it('lists Kits with all it shows about them', () => {
    expect(() => Schema.decodeUnknownSync(Schema.Array(Kit))(listed, { onExcessProperty: 'error' })).not.toThrow()
  })

  it('lists each Kit once', () => {
    const names = listed.map(kit => kit.name)

    expect(new Set(names).size).toBe(names.length)
  })

  it('counts the Loops that come with Kitman', () => {
    expect(kitLoops).toHaveLength(loops.length)
    expect(saysOf('@kitman-sh/software-engineering')).toMatch(new RegExp(`^${loops.length} Loops `, 'u'))
  })

  it('says of Go-to-market what the Kit says', () => {
    const { description } = Schema.decodeUnknownSync(Package)(read('kits/go-to-market/package.json'))

    expect(saysOf('@kitman-sh/go-to-market')).toBe(description)
  })
})

describe('the shipped Loops', () => {
  it('have a guide, a title and a line each', () => {
    for (const loop of loops) {
      expect(read(`apps/web/content/docs/loops/${loop.id}.md`)).toContain(`title: ${loop.title}\n`)
      expect(loop.says).not.toBe('')
    }
  })

  it('have their tricks', () => {
    expect(trickOf(read('apps/web/content/docs/loops/build.md'))).toBe('Fetch')
    expect(trickOf(read('apps/web/content/docs/loops/errand.md'))).toBeUndefined()
  })
})

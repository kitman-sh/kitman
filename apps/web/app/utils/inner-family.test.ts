import { Atom } from '@effect/atom-vue'
import { describe, expect, test } from 'vitest'
import { forgetUnheld } from '~~/test/forget-unheld'
import { innerFamily } from './inner-family'

// Many, since Bun's collector can spare one that is still on its stack.
const workspaces = Array.from({ length: 100 }, (_, index) => `ws-${index}`)

type PagesByTeam = (workspace: string) => (team: string) => Atom.Writable<number>

/** How many Workspaces have another atom after a garbage collection, though the one they had is still held. */
const partedByCollection = async (pages: PagesByTeam) => {
  const held = workspaces.map(workspace => pages(workspace)('team-1'))

  await forgetUnheld()

  return workspaces.filter((workspace, index) => pages(workspace)('team-1') !== held[index]).length
}

describe('an inner family', () => {
  test('keeps its atoms for as long as they are held, which a plain one does not', async () => {
    // oxlint-disable-next-line kitman/no-nested-atom-family -- what the rule guards against
    const plain = Atom.family((_workspace: string) => Atom.family((_team: string) => Atom.make(1)))
    const held = Atom.family((_workspace: string) => innerFamily((_team: string) => Atom.make(1)))

    expect(await partedByCollection(plain)).toBeGreaterThan(0)
    expect(await partedByCollection(held)).toBe(0)
  })

  test('is kept through each family between it and the outermost', async () => {
    const pages = Atom.family((_workspace: string) =>
      innerFamily((_team: string) => innerFamily((_request: string) => Atom.make(1)))
    )

    expect(await partedByCollection(workspace => team => pages(workspace)(team)('active'))).toBe(0)
  })

  test('makes an atom per key', () => {
    const pages = Atom.family((_workspace: string) => innerFamily((_team: string) => Atom.make(1)))

    expect(pages('ws-1')('team-1')).toBe(pages('ws-1')('team-1'))
    expect(pages('ws-1')('team-2')).not.toBe(pages('ws-1')('team-1'))
    expect(pages('ws-2')('team-1')).not.toBe(pages('ws-1')('team-1'))
  })

  test('goes, with its atoms, once nobody holds them', async () => {
    const pages = Atom.family((_workspace: string) => innerFamily((_team: string) => Atom.make(1)))

    const made = workspaces.flatMap(workspace => [
      new WeakRef(pages(workspace)),
      new WeakRef(pages(workspace)('team-1'))
    ])

    await forgetUnheld()
    expect(made.filter(ref => ref.deref() === undefined).length).toBeGreaterThan(workspaces.length)
  })
})

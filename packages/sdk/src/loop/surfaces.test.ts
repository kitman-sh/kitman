import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import {
  agent,
  changedSurfaces,
  defineLoop,
  deletedFiles,
  DescribedSurfaces,
  InvalidSurfaceAddress,
  scriptedFailure,
  surface,
  surfaceAddress,
  surfaces,
  SurfaceWithoutCapture,
  testLoop,
  UnknownSurface,
  UnpinnedSurface
} from './index'

const base = 'a'.repeat(40)

const middle = 'b'.repeat(40)

const head = 'c'.repeat(40)

const digest = 'd'.repeat(64)

const binding = { repoBindingId: 'repo-1', baseCommit: base }

const web = {
  name: 'web',
  paths: ['apps/web/**'],
  guide: { path: 'apps/web/DESIGN.md', text: '# Design' },
  variants: ['desktop', 'phone'],
  hasCapture: true,
  skills: ['web-design'],
  definitionDigest: digest
}

const described: DescribedSurfaces = { binding, surfaces: [web], problems: [] }

const none: DescribedSurfaces = { binding, surfaces: [], problems: [] }

const judging = defineLoop({
  id: 'judging',
  title: 'Judging',
  input: Schema.Struct({ from: Schema.String, to: Schema.String }),
  output: Schema.Array(Schema.String),
  agents: {},
  checkout: 'read',
  capabilities: ['verify'],
  run: ({ from, to }) => Effect.flatMap(surfaces('surfaces'), found => changedSurfaces('touched', found, { from, to }))
})

const looking = defineLoop({
  id: 'looking',
  title: 'Looking',
  input: Schema.Struct({ head: Schema.String }),
  output: Schema.String,
  agents: { looker: 'looker' },
  checkout: 'read',
  capabilities: ['verify', 'agent_work', 'surfaces'],
  run: input =>
    Effect.gen(function* () {
      const found = yield* surfaces('surfaces')

      return yield* agent('looker')('look', {
        prompt: 'Look at the page.',
        output: Schema.String,
        surfaces: found.surfaces.map(({ name }) => surface(found, name, { at: input.head }))
      })
    })
})

/** What the history `base`, `middle`, `head` changed: the web app first, then only the database. */
const changedFiles = (from: string, to: string) =>
  from === base && to === head
    ? ['apps/web/x.vue', 'packages/db/y.ts']
    : from === middle && to === head
      ? ['packages/db/y.ts']
      : []

describe('surfaces', () => {
  it.effect('gives a Loop what its script says the repository declares', () =>
    Effect.gen(function* () {
      const reading = defineLoop({
        ...judging,
        input: Schema.Struct({}),
        output: DescribedSurfaces,
        run: () => surfaces('all')
      })

      const run = yield* testLoop(reading, { input: {}, surfaces: { all: described } })
      const unscripted = yield* testLoop(reading, { input: {} })

      const refused = yield* testLoop(reading, {
        input: {},
        surfaces: { all: scriptedFailure('The Run has no repository') }
      })

      expect(run.result).toEqual(Exit.succeed(described))
      expect(run.steps.map(step => `${step.kind} ${step.name}`)).toEqual(['verify all'])
      expect(unscripted.result).toMatchObject(Exit.succeed({ surfaces: [], problems: [] }))
      expect(String(refused.result)).toContain('The Run has no repository')
    })
  )
})

describe('changedSurfaces', () => {
  it.effect('names the Surfaces whose paths the change between the two commits touched', () =>
    Effect.gen(function* () {
      const script = { surfaces: { surfaces: described }, changedFiles }
      const whole = yield* testLoop(judging, { ...script, input: { from: base, to: head } })
      const later = yield* testLoop(judging, { ...script, input: { from: middle, to: head } })

      expect(whole.result).toEqual(Exit.succeed(['web']))
      expect(later.result).toEqual(Exit.succeed([]))

      expect(whole.surfacesLaunches).toEqual([
        { step: 'surfaces', kind: 'describe' },
        { step: 'touched', kind: 'changed', from: base, to: head, surfaces: [{ name: 'web', paths: ['apps/web/**'] }] }
      ])
    })
  )

  it.effect('names none for a change that only touches packages/db, though the branch moved on after `to`', () =>
    Effect.gen(function* () {
      const pushed = 'e'.repeat(40)

      const run = yield* testLoop(judging, {
        input: { from: middle, to: head },
        surfaces: { surfaces: described },
        changedFiles: (from, to) => (to === pushed ? ['apps/web/x.vue'] : changedFiles(from, to))
      })

      expect(run.result).toEqual(Exit.succeed([]))
    })
  )

  it.effect('asks nothing when the repository declares no Surface', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(judging, { input: { from: base, to: head }, surfaces: { surfaces: none } })

      expect(run.result).toEqual(Exit.succeed([]))
      expect(run.surfacesLaunches.map(({ step }) => step)).toEqual(['surfaces'])
    })
  )
})

describe('deletedFiles', () => {
  const removing = (files: readonly string[]) =>
    defineLoop({ ...judging, run: ({ from, to }) => deletedFiles('deleted', files, { from, to }) })

  const script = {
    input: { from: base, to: head },
    deletedFiles: (from: string, to: string) => (from === base && to === head ? ['apps/web/x.vue', 'README.md'] : [])
  }

  it.effect('gives those of the files asked for that the change deletes, and the same on replay', () =>
    Effect.gen(function* () {
      const loop = removing(['apps/web/x.vue', 'apps/web/x.vue', 'apps/web/y.vue'])
      const run = yield* testLoop(loop, script)
      const replayed = yield* testLoop(loop, { ...script, deletedFiles: () => [], journal: run.journal })

      expect(run.result).toEqual(Exit.succeed(['apps/web/x.vue']))
      expect(replayed.result).toEqual(run.result)
      expect(run.surfacesLaunches).toEqual([
        { step: 'deleted', kind: 'deleted', from: base, to: head, files: ['apps/web/x.vue', 'apps/web/y.vue'] }
      ])
    })
  )

  it.effect('asks nothing for no files', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(removing([]), script)

      expect(run.result).toEqual(Exit.succeed([]))
      expect(run.surfacesLaunches).toEqual([])
    })
  )
})

describe('surface', () => {
  it('refers to a described Surface at a commit', () => {
    expect(surface(described, 'web', { at: head })).toEqual({
      name: 'web',
      repoBindingId: 'repo-1',
      baseCommit: base,
      definitionDigest: digest,
      commit: head
    })
  })

  it('throws for a name the repository does not declare, naming it', () => {
    expect(() => surface(described, 'desktop', { at: head })).toThrow(UnknownSurface)
    expect(() => surface(described, 'desktop', { at: head })).toThrow(
      'The repository declares no Surface "desktop"; it declares web'
    )
  })

  it('throws for a commit that is not a full SHA', () => {
    expect(() => surface(described, 'web', { at: 'main' })).toThrow(UnpinnedSurface)
  })
})

describe('surfaceAddress', () => {
  it.each(['https://kitman.example', 'http://localhost:3000/', 'https://kitman.example/app/@me'])(
    'refers to a described Surface deployed at %s, at the commit its definition was approved at',
    url => {
      expect(surfaceAddress(described, 'web', { url })).toEqual({
        kind: 'address',
        name: 'web',
        repoBindingId: 'repo-1',
        baseCommit: base,
        definitionDigest: digest,
        url
      })
    }
  )

  it.each([
    'ftp://kitman.example/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'kitman.example',
    '',
    'http:kitman.example',
    'https://',
    'https://kitman.example:99999/',
    ' https://kitman.example/',
    'https://kitman.example/a b',
    'https:\\\\kitman.example'
  ])('throws for "%s", naming it', url => {
    expect(() => surfaceAddress(described, 'web', { url })).toThrow(InvalidSurfaceAddress)
    expect(() => surfaceAddress(described, 'web', { url })).toThrow(`cannot be captured at "${url}"`)
  })

  it.each([
    ['https://ann:hunter2@kitman.example/app', 'https://[credentials]@kitman.example/app'],
    ['https://ann@kitman.example', 'https://[credentials]@kitman.example'],
    ['https://kitman.example/app?token=hunter2', 'https://kitman.example/app?[left out]'],
    ['https://kitman.example/app?', 'https://kitman.example/app?[left out]'],
    ['https://kitman.example/#hunter2', 'https://kitman.example/#[left out]']
  ])('throws for %s, naming it without what may be secret', (url, shown) => {
    const refused = () => surfaceAddress(described, 'web', { url })

    expect(refused).toThrow(new InvalidSurfaceAddress({ surface: 'web', url: shown }))
    expect(refused).toThrow(`Surface "web" cannot be captured at "${shown}"`)
  })

  it('throws for a Surface with no capture hook, and for a name the repository does not declare, naming it', () => {
    const url = 'https://kitman.example'
    const hookless = { ...described, surfaces: [{ ...web, hasCapture: false }] }

    expect(() => surfaceAddress(hookless, 'web', { url })).toThrow(SurfaceWithoutCapture)
    expect(() => surfaceAddress(hookless, 'web', { url })).toThrow('Surface "web" cannot be captured at an address')
    expect(() => surfaceAddress(described, 'desktop', { url })).toThrow(UnknownSurface)
  })
})

describe('an agent given a Surface', () => {
  const script = { input: { head }, surfaces: { surfaces: described }, outputs: { look: 'fine' } }

  it.effect('fails its Step before the agent starts when it is given an address, naming it', () =>
    Effect.gen(function* () {
      const visiting = defineLoop({
        ...looking,
        run: () =>
          Effect.gen(function* () {
            const address = surfaceAddress(yield* surfaces('surfaces'), 'web', { url: 'https://kitman.example' })

            return yield* agent('looker')('look', {
              prompt: 'Look at the page.',
              output: Schema.String,
              // @ts-expect-error -- an address is no Surface an agent can be given
              surfaces: [address]
            })
          })
      })

      const run = yield* testLoop(visiting, script)

      expect(run.agentLaunches).toEqual([])
      expect(run.steps.at(-1)).toMatchObject({
        name: 'look',
        status: 'failed',
        error: {
          code: 'SurfaceAddressRefused',
          reason: expect.stringContaining('Surface web at https://kitman.example cannot be given to an agent')
        }
      })
    })
  )

  it.effect('takes its Step with the Surface brought up at the scripted address', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(looking, { ...script, broughtUp: { web: { address: 'http://localhost:4100/' } } })

      expect(run.result).toEqual(Exit.succeed('fine'))

      expect(run.agentLaunches).toMatchObject([
        {
          step: 'look',
          surfaces: [
            { name: 'web', ...binding, definitionDigest: digest, commit: head, address: 'http://localhost:4100/' }
          ]
        }
      ])
    })
  )

  it.effect('fails its Step before the agent starts when the Surface does not come up', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(looking, {
        ...script,
        broughtUp: { web: scriptedFailure('Surface web did not come up', 'SurfaceUpFailed') }
      })

      expect(run.agentLaunches).toEqual([])

      expect(run.steps.at(-1)).toMatchObject({
        name: 'look',
        status: 'failed',
        error: { reason: 'Surface web did not come up', code: 'SurfaceUpFailed' }
      })
    })
  )

  it.effect('is refused its Surface when the Run was not granted surfaces', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(looking, { ...script, grant: ['verify', 'agent_work'] })

      expect(run.agentLaunches).toEqual([])
      expect(String(run.result)).toContain('needs the "surfaces" capability')
    })
  )

  it.effect('is not brought its Surface again on replay', () =>
    Effect.gen(function* () {
      const first = yield* testLoop(looking, script)
      const replayed = yield* testLoop(looking, { ...script, journal: first.journal })

      expect(replayed.result).toEqual(Exit.succeed('fine'))
      expect(replayed.activities).toEqual([])
      expect(replayed.agentLaunches).toEqual([])
      expect(replayed.surfacesLaunches).toEqual([])
    })
  )
})

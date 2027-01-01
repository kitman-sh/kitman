import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it, test } from '@effect/vitest'
import * as RuntimeType from '@kitman/core/runtime-type'
import { parseMarkdown, type Node } from 'comark'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { fileURLToPath } from 'node:url'
import { buildDocsIndex, GuidesUrl } from './docs-index-build'
import { docsIndexModule, GuideMissing, readDocsSources, scopeTasksModule } from './docs-index-sources'
import { docsIndex } from './docs-index.generated'
import { pinnedLink, readDoc, searchDocs } from './docs-search'

const root = fileURLToPath(new URL('../../../../', import.meta.url))

describe('docs search', () => {
  test('finds the Override and Agent layers sections when asked how to override an Agent harness for a Team', () => {
    const { items } = searchDocs({ query: 'override an agent harness for a team' })

    expect(items[0]).toMatchObject({
      title: 'Override › Model Profiles',
      path: 'choose-and-measure-models/override#model-profiles',
      link: 'https://kitman.sh/docs/choose-and-measure-models/override#model-profiles'
    })

    const layers = items.find(hit => hit.path === 'loop-operations#agents-and-effort')

    expect(layers).toMatchObject({
      title: 'Loop Operations Guide › Agents and effort',
      path: 'loop-operations#agents-and-effort',
      link: 'https://kitman.sh/docs/loop-operations#agents-and-effort'
    })
    expect(layers?.excerpt).toContain('overrides one')
    expect(layers?.excerpt.length).toBeLessThanOrEqual(240)
  })

  test('finds the Override page for Model Profile and Agent Rule queries', () => {
    expect(searchDocs({ query: 'Model Profile' }).items[0]?.path).toBe(
      'choose-and-measure-models/override#model-profiles'
    )
    expect(searchDocs({ query: 'Agent Rule' }).items[0]?.path).toBe(
      'choose-and-measure-models/override#unconditional-agent-rules'
    )
  })

  test('finds the Route section for Classifier and Fact queries', () => {
    const classifierPaths = searchDocs({ query: 'Classifier' }).items.map(hit => hit.path.split('#')[0])
    const factPaths = searchDocs({ query: 'Fact' }).items.map(hit => hit.path.split('#')[0])

    expect(classifierPaths).toContain('choose-and-measure-models/route')
    expect(factPaths).toContain('choose-and-measure-models/route')
  })

  test('puts the page a query is the title of first', () => {
    expect(searchDocs({ query: 'Sandbox' }).items[0]?.path).toBe('run/sandbox')
    expect(searchDocs({ query: 'revert' }).items[0]?.path).toBe('loops/revert')
  })

  test('shows words, not Markdown, and does not repeat the title', () => {
    for (const { path, title, excerpt } of searchDocs({ query: 'sandbox runner build', limit: 50 }).items) {
      if (path.startsWith('sdk/')) continue

      expect(excerpt).not.toMatch(/\*\*|\]\(|\|/u)
      expect(excerpt.startsWith(title.split(' › ').at(-1) ?? title)).toBe(false)
    }
  })

  test('finds the SDK type that declares Agent fallbacks', () => {
    const paths = searchDocs({ query: 'AgentConfig fallbacks' }).items.map(hit => hit.path)

    expect(paths).toContain('sdk/loop/config#AgentConfig')
  })

  test('finds how to scope a Task', () => {
    const [first] = searchDocs({ query: 'scope a task' }).items

    expect(first?.path.split('#')[0]).toBe('scope-tasks')
  })

  test('finds the PM section when asked how to turn on the PM', () => {
    const [first] = searchDocs({ query: 'turn on the PM' }).items

    expect(first?.path).toBe('use/missions#a-pm')
  })

  test('returns at most the limit, and how many sections matched', () => {
    const result = searchDocs({ query: 'runner', limit: 2 })

    expect(result.items).toHaveLength(2)
    expect(result.total).toBeGreaterThan(2)
  })

  test('ranks the SDK type a query names above the types that share its words', () => {
    const [first] = searchDocs({ query: 'AgentConfig' }).items

    expect(first?.path).toBe('sdk/loop/config#AgentConfig')
  })

  test('ranks the same with punctuation around the query', () => {
    const paths = (query: string) => searchDocs({ query, limit: 4 }).items.map(hit => hit.path)

    expect(paths('harness?')).toEqual(paths('harness'))
    expect(paths('AgentConfig?')).toEqual(paths('AgentConfig'))
  })

  test('folds a short word and its -es form together', () => {
    const paths = (query: string) => searchDocs({ query, limit: 4 }).items.map(hit => hit.path)

    expect(paths('uses')).toEqual(paths('use'))
  })

  test('finds the Finding related work guide for embedder queries', () => {
    const paths = searchDocs({ query: 'embedder' }).items.map(hit => hit.path.split('#')[0])

    expect(paths).toContain('finding-related-work')
  })

  test('finds nothing for words no section has', () => {
    expect(searchDocs({ query: 'zzyzx' })).toEqual({ items: [], total: 0 })
  })
})

describe('docs read', () => {
  test('reads a section whole', () => {
    const section = readDoc({ path: 'loop-operations#agents-and-effort' })

    expect(section).toMatchObject({ title: 'Loop Operations Guide › Agents and effort' })
    expect('text' in section && section.text).toContain('fallbacks: []` clears them')
  })

  test('reads a section with the sections nested under it, and not the next one', () => {
    const section = readDoc({ path: 'runner-operations#your-machines-runner' })
    const text = 'text' in section ? section.text : ''

    expect(text).toContain('### Default Harness')
    expect(text).not.toContain('## Scope and scheduling boundaries')
  })

  test('reads a guide by its slug or its web link', () => {
    const guide = readDoc({ path: '/docs/kits' })

    expect(guide).toMatchObject({ path: 'kits', title: 'Kits Guide' })
    expect('text' in guide && guide.text).toContain('## Publishing to npm')
    expect(readDoc({ path: 'https://kitman.sh/knowledge/docs/loop-operations#agents-and-effort' })).toMatchObject({
      path: 'loop-operations#agents-and-effort'
    })
    expect(readDoc({ path: 'https://kitman.sh/docs' })).toMatchObject({ path: 'index' })
    expect(readDoc({ path: 'getting-started#set-up-your-machine' })).toMatchObject({ path: 'start/first-fetch' })
    expect(readDoc({ path: 'https://kitman.sh/docs/loops' })).toMatchObject({ path: 'loops' })
    expect(readDoc({ path: '/docs/runner-operations#herdr-core' })).toMatchObject({
      path: 'runner-operations#herdr-core'
    })
  })

  test('reads an SDK type, with its doc comments', () => {
    const type = readDoc({ path: 'sdk/loop/config#AgentConfig' })

    expect('text' in type && type.text).toContain('readonly extends?: string')
    expect('text' in type && type.text).toContain('Harnesses to launch on, in order')
  })

  test('links an SDK type at the released SDK version, and a checkout at the newest', () => {
    const link = 'https://cdn.jsdelivr.net/npm/@kitman-sh/sdk/types/packages/sdk/src/loop/config.d.ts'

    expect(pinnedLink(link, '0.11.7')).toBe(
      'https://cdn.jsdelivr.net/npm/@kitman-sh/sdk@0.11.7/types/packages/sdk/src/loop/config.d.ts'
    )
    expect(pinnedLink(link, undefined)).toBe(link)
    expect(pinnedLink('https://kitman.sh/docs/kits', '0.11.7')).toBe('https://kitman.sh/docs/kits')
  })

  test('suggests sections for a path it does not have', () => {
    const missing = readDoc({ path: 'loop-operations#agent-layers' })

    expect(missing).toMatchObject({ error: { code: 'doc_not_found' } })
    expect('error' in missing && missing.error.suggestions).toContain('loop-operations#agents-and-effort')
  })
})

describe('docs index', () => {
  it.effect('covers every guide in apps/web/content/docs', () =>
    Effect.gen(function* () {
      const { guides } = yield* readDocsSources(root)

      expect(guides.length).toBeGreaterThan(10)
      expect(guides.flatMap(({ slug }) => (docsIndex.some(section => section.path === slug) ? [] : [slug]))).toEqual([])
    }).pipe(Effect.provide(BunServices.layer))
  )

  test('covers the SDK types for Kits, Agents and Loops', () => {
    const paths = docsIndex.map(section => section.path)

    expect(paths).toEqual(
      expect.arrayContaining([
        'sdk/loop/config#AgentConfig',
        'sdk/loop/config#KitConfig',
        'sdk/loop/config#defineKit',
        'sdk/loop/define#LoopDefinition',
        'sdk/loop/define#defineLoop'
      ])
    )
  })

  test('takes no heading from inside a code block', () => {
    const index = buildDocsIndex({
      guides: [
        {
          slug: 'g',
          markdown: '---\ntitle: Guide\n---\n\n# Guide\n\nIntro.\n\n## Set up\n\n```sh\n# not a heading\n```\n'
        }
      ],
      sdk: []
    })

    expect(index.map(section => [section.path, section.title])).toEqual([
      ['g', 'Guide'],
      ['g#set-up', 'Guide › Set up']
    ])
  })

  it.effect('links each guide section to the heading id its web page renders', () =>
    Effect.gen(function* () {
      const { guides } = yield* readDocsSources(root)

      const rendered = yield* Effect.forEach(guides, ({ slug, markdown }) =>
        Effect.map(
          Effect.promise(() => parseMarkdown(markdown)),
          ({ nodes }) => headingIds(nodes).map(id => `${guideLink(slug)}#${id}`)
        )
      )

      const linked = docsIndex.flatMap(section => (section.link.includes('#') ? [section.link] : []))

      expect(linked.toSorted()).toEqual(rendered.flat().toSorted())
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('is generated from the docs and SDK in this checkout', () =>
    Effect.gen(function* () {
      const fresh = docsIndexModule(buildDocsIndex(yield* readDocsSources(root)))

      expect(fresh, 'docs-index.generated.ts is out of date: run bun apps/mcp/scripts/generate-docs-index.ts').toBe(
        docsIndexModule(docsIndex)
      )
    }).pipe(Effect.provide(BunServices.layer))
  )

  it('is generated with a line for each line of a guide, so changes to two of them merge', () => {
    const lines = docsIndexModule([
      { path: 'cli', title: 'CLI', level: 1, link: `${GuidesUrl}/cli`, text: 'One.\n\nTwo "quoted".' }
    ]).split('\n')

    expect(lines).toEqual(expect.arrayContaining(['"One.",', '"",', String.raw`"Two \"quoted\".",`]))
  })

  it.effect('the scope-tasks text is generated from the guide in this checkout', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const fresh = yield* scopeTasksModule(buildDocsIndex(yield* readDocsSources(root)))

      expect(
        yield* fs.readFileString(`${root}packages/core/src/scope-tasks.generated.ts`),
        'scope-tasks.generated.ts is out of date: run bun apps/mcp/scripts/generate-docs-index.ts'
      ).toBe(fresh)
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('generates no scope-tasks text without the guide', () =>
    Effect.gen(function* () {
      const nestedOnly = docsIndex.filter(section => section.path !== 'scope-tasks')

      expect(yield* Effect.flip(scopeTasksModule(nestedOnly))).toBeInstanceOf(GuideMissing)
    })
  )
})

const guideLink = (slug: string) => (slug === 'index' ? 'https://kitman.sh/docs' : `https://kitman.sh/docs/${slug}`)

/** The ids the web's renderer gives the headings below a guide's title. */
const headingIds = (nodes: readonly Node[]): string[] =>
  nodes.flatMap(node => {
    if (RuntimeType.isString(node) || node[0] === null) return []
    const [tag, attributes, ...children] = node
    const id = /^h[2-6]$/u.test(tag) ? attributes.id : undefined

    return [...(RuntimeType.isString(id) ? [id] : []), ...headingIds(children)]
  })

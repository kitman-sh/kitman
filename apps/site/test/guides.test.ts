import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { beforeAll, describe, expect, test } from 'vitest'
import { parseGuide } from '../server/docs/parse-guide'
import { docsIndex } from '../../mcp/src/docs/docs-index.generated'
import { docsAddress, docsGroupOf, docsOrder, type DocsPage, ways } from '../shared/docs'
import { selfHostFolder } from '../self-host'
import { appPages, site } from '../shared/site'
import { sitePages } from '../site-pages'

type Nodes = DocsPage['body']

type Element = Extract<Nodes[number], readonly [string, ...unknown[]]>

const elementsOf = (nodes: Nodes): readonly Element[] =>
  nodes.flatMap(node => (Array.isArray(node) && node[0] !== null ? [node] : []))

const childrenOf = ([, , ...children]: Element): Nodes => children

const everyElement = (nodes: Nodes): readonly Element[] =>
  elementsOf(nodes).flatMap(element => [element, ...everyElement(childrenOf(element))])

/** The words under these, without the code, where `::` is C++ or Rust. */
const wordsOf = (nodes: Nodes): readonly string[] =>
  nodes.flatMap(node => {
    if (!Array.isArray(node)) return [node]

    return node[0] === null || node[0] === 'code' || node[0] === 'pre' ? [] : wordsOf(childrenOf(node))
  })

const filesIn = (folder: URL, ending: string) =>
  readdirSync(folder, { recursive: true, encoding: 'utf8' }).flatMap(file =>
    file.endsWith(ending) ? [{ file, text: readFileSync(new URL(file, folder), 'utf8') }] : []
  )

const guideFiles = filesIn(new URL('../../web/content/docs/', import.meta.url), '.md')

const publicFolder = new URL('../public/', import.meta.url)

const manifestsFolder = new URL('../../../deploy/kubernetes/', import.meta.url)

const manifestsAddress = 'https://raw.githubusercontent.com/kitman-sh/kitman/master/deploy/kubernetes/'

/** Files the server writes. */
const written = ['/changelog.xml', '/llms-full.txt', '/llms.txt', '/robots.txt', '/sitemap.xml']

const guidePath = (file: string) => file.replace(/\.md$/u, '').replace(/(?:^|\/)index$/u, '')

const guides = new Map<string, { readonly markdown: string; readonly page: DocsPage }>()

beforeAll(async () => {
  for (const { file, text } of guideFiles)
    guides.set(guidePath(file), { markdown: text, page: await parseGuide(guidePath(file), text, file) })
})

/** What is wrong with each guide, by its path. */
const problems = (find: (guide: { readonly markdown: string; readonly page: DocsPage }) => readonly string[]) =>
  [...guides].flatMap(([path, guide]) => find(guide).map(problem => `${path}: ${problem}`))

describe('the guides', () => {
  test('are each in docs-groups.ts, or a page under one that is and links it', () => {
    const lost = [...guides.keys()].filter(path => path !== '' && docsGroupOf(path) === undefined)

    const unlinked = [...guides.keys()].filter(path => {
      const parent = docsOrder.find(page => path.startsWith(`${page.path}/`))

      return parent !== undefined && !docsOrder.some(page => page.path === path)
        ? guides.get(parent.path)?.markdown.includes(`](/docs/${path})`) !== true
        : false
    })

    expect(lost).toEqual([])
    expect(unlinked).toEqual([])
  })

  test('are there for every page docs-groups.ts names, once', () => {
    const paths = docsOrder.map(page => page.path)

    expect(paths.filter(path => !guides.has(path))).toEqual([])
    expect(new Set(paths).size).toBe(paths.length)
  })

  test('have a title and a description', () => {
    expect(
      problems(({ page }) => [
        ...(page.title === '' ? ['no title'] : []),
        ...(page.description === '' ? ['no description'] : [])
      ])
    ).toEqual([])
  })

  test('parse whole: a block that is not closed takes the rest of its page with it', () => {
    const headingsIn = (markdown: string) =>
      markdown.replaceAll(/^(`{3,})[\s\S]*?^\1$/gmu, '').match(/^## .+$/gmu)?.length ?? 0

    expect(
      problems(({ markdown, page }) => {
        const atTop = elementsOf(page.body).filter(([tag]) => tag === 'h2').length

        return [
          ...(atTop === headingsIn(markdown) ? [] : [`${headingsIn(markdown)} headings, ${atTop} at the top level`]),
          ...wordsOf(page.body).flatMap(words => (words.includes('::') ? [`"::" is left in "${words}"`] : []))
        ]
      })
    ).toEqual([])
  })

  test('show every way in each block of ways', () => {
    const all = ways.map(({ id }) => id).join()

    expect(
      problems(({ page }) =>
        everyElement(page.body).flatMap(element => {
          if (element[0] !== 'ways') return []

          const shown = elementsOf(childrenOf(element))
            .map(([, attributes]) => attributes.name)
            .join()

          return shown === all ? [] : [`a block of ways has ${shown}`]
        })
      )
    ).toEqual([])
  })
})

describe('the Compose file', () => {
  const file = 'compose.yml'

  test("is the repository's own, with no other in its place", () => {
    expect(readdirSync(selfHostFolder)).toEqual([file])
    expect(existsSync(new URL(file, publicFolder))).toBe(false)
  })

  test('is the one the guides tell people to get and to start', () => {
    const told = [...guides.values()]
      .flatMap(({ markdown }) => [...markdown.matchAll(/curl \S+ (https:\/\/\S+\.ya?ml)$/gmu)])
      .flatMap(([, address = '']) => (address.startsWith(manifestsAddress) ? [] : [address]))

    expect(new Set(told)).toEqual(new Set([`${site.url}/${file}`]))
    expect(
      problems(
        ({ markdown }) =>
          markdown.match(
            /^\s*docker compose .*--build|\brun `docker compose [^`\n]*--build|git clone \S*kitman-sh\/kitman/gimu
          ) ?? []
      )
    ).toEqual([])
  })
})

describe('the Kubernetes manifests', () => {
  test('are each one the guides tell people to get or to apply, and no other', () => {
    const told = [...guides.values()]
      .flatMap(({ markdown }) => [...markdown.matchAll(/https:\/\/\S+\.ya?ml$/gmu)])
      .flatMap(([address]) => (address.startsWith(manifestsAddress) ? [address.slice(manifestsAddress.length)] : []))

    expect(new Set(told)).toEqual(new Set(readdirSync(manifestsFolder)))
  })
})

describe('links', () => {
  /** Why a link leads nowhere, if it does. */
  const broken = (link: string) => {
    const [address = '', anchor] = link.replace(site.url, '').split('#')
    const path = address.replace(/(?<=.)\/$/u, '') || '/'

    if (path === site.app || path.startsWith(`${site.app}/`)) return []

    // The site sends the app's own pages on to the app.
    if (appPages.some(page => path === `/${page}` || path.startsWith(`/${page}/`))) return []

    // Files: the guides as Markdown, the ones the server writes, and the rest in public/.
    if (/^\/docs(?:\/.+)?\.md$/u.test(path))
      return guides.has(path.replace(/^\/docs\/?/u, '').replace(/\.md$/u, '')) ? [] : [`${link} is not a guide`]

    if (/\.[a-z0-9]+$/u.test(path))
      return written.includes(path) ||
        [publicFolder, selfHostFolder].some(folder => existsSync(new URL(`.${path}`, folder)))
        ? []
        : [`${link} is not there`]

    // A page of its own, not the list of guides that agents read there.
    if (path === '/docs') return anchor === undefined ? [] : [`${link} has no headings`]
    const guide = guides.get(path.replace(/^\/docs\//u, ''))

    if (path.startsWith('/docs/') && guide !== undefined) {
      const ids = everyElement(guide.page.body).map(([, attributes]) => attributes.id)

      return anchor === undefined || ids.includes(anchor) ? [] : [`${link} has no such heading`]
    }

    return sitePages.includes(path) ? [] : [`${link} leads nowhere`]
  }

  const inside = (link: string) => /^\/(?!\/)/u.test(link) || link === site.url || link.startsWith(`${site.url}/`)

  test('in the guides lead somewhere, anchors included', () => {
    expect(
      problems(({ page }) =>
        everyElement(page.body).flatMap(([tag, { href }]) => {
          if (tag !== 'a') return []
          const link = String(href)

          // A link to a heading of its own page.
          if (link.startsWith('#')) return broken(`/docs${page.path === '' ? '' : `/${page.path}`}${link}`)

          return inside(link) ? broken(link) : []
        })
      )
    ).toEqual([])
  })

  test('in what the docs search finds lead somewhere, anchors included', () => {
    const links = docsIndex.flatMap(section => docsAddress(section) ?? [])

    expect(links.length).toBeGreaterThan(docsOrder.length)
    expect(links.filter(inside).flatMap(broken)).toEqual([])
  })

  test('in the pages lead somewhere, anchors included', () => {
    const wrong = [new URL('../app/', import.meta.url), new URL('../shared/', import.meta.url)]
      .flatMap(folder => [...filesIn(folder, '.vue'), ...filesIn(folder, '.ts')])
      .flatMap(({ file, text }) =>
        [...text.matchAll(/\b(?:to|href)(?:=|: )["'](\/[^"'$]*)["']/gu)].flatMap(([, link = '']) =>
          broken(link).map(problem => `${file}: ${problem}`)
        )
      )

    expect(wrong).toEqual([])
  })
})

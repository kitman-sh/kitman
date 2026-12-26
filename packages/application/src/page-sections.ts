import { journalEntryBytes, journalEntryMaxBytes } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Stream from 'effect/Stream'
import { ApplicationError } from './errors'
import { pageTree, type PageElement } from './page-tree'

/** A page's section ids in document order, and those of the sections marked as changed. */
export type PageSections = { readonly ids: readonly string[]; readonly changed: readonly string[] }

/** The deepest nesting a page is read to, as deep as Chromium builds one. */
const maxDepth = 512

/** Bounds the memory a page's tree takes, which holds neither text nor any attribute not read below. */
const maxElements = 1_000_000

/** Bounds the memory a tag takes while it is read. */
const maxAttributes = 256

/** Bounds the memory a name or character reference takes, neither of which can be read in parts. */
const maxNameLength = 65_536

/** Leaves the rest of a journal entry's cap to what the journal wraps a result in. */
const maxSectionsBytes = journalEntryMaxBytes / 2

const tooComplex = (reason: string) => new ApplicationError('run_file_page_too_complex', reason)

const attributeOf = (element: PageElement, name: string) =>
  element.attributes.find(attribute => attribute.name === name)?.value

const sectionsOf = (elements: Iterable<PageElement>): PageSections => {
  const sections: { readonly element: PageElement; readonly id: string }[] = []
  const holdsChange = new Set<PageElement>()

  for (const element of elements) {
    const id = element.tagName === 'section' ? attributeOf(element, 'id') : undefined

    if (id !== undefined && id !== '') sections.push({ element, id })

    if (attributeOf(element, 'data-changed') === undefined) continue

    for (
      let around: PageElement | undefined = element;
      around !== undefined && !holdsChange.has(around);
      around = around.parent
    )
      holdsChange.add(around)
  }

  return {
    ids: sections.map(section => section.id),
    changed: sections.flatMap(({ element, id }) => (holdsChange.has(element) ? [id] : []))
  }
}

const keepsAttribute = (tagName: string, attribute: string) =>
  attribute === 'data-changed' || (attribute === 'id' && tagName === 'section')

/** A tree that throws an ApplicationError once the page passes one of the limits above. */
const boundedTree = () =>
  pageTree(keepsAttribute, {
    created: elements => {
      if (elements > maxElements) throw tooComplex(`The page has more than ${maxElements} elements`)
    },
    opened: depth => {
      if (depth > maxDepth) throw tooComplex(`The page nests elements more than ${maxDepth} deep`)
    },
    attributed: attributes => {
      if (attributes > maxAttributes) throw tooComplex(`The page has a tag with more than ${maxAttributes} attributes`)
    },
    named: length => {
      if (length > maxNameLength)
        throw tooComplex(`The page has a name or character reference longer than ${maxNameLength} characters`)
    }
  })

/** Reads the sections of an HTML page's UTF-8 bytes as they arrive, running and fetching nothing in it. */
export const readPageSections = <E, R>(
  html: Stream.Stream<Uint8Array, E, R>
): Effect.Effect<PageSections, E | ApplicationError, R> =>
  Effect.gen(function* () {
    const tree = yield* Effect.sync(boundedTree)

    const parsing = (parse: () => void) =>
      Effect.suspend(() => {
        try {
          return Effect.succeed(parse())
        } catch (cause) {
          return cause instanceof ApplicationError ? Effect.fail(cause) : Effect.die(cause)
        }
      })

    yield* html.pipe(
      Stream.decodeText,
      Stream.runForEach(text => parsing(() => tree.write(text)))
    )
    yield* parsing(() => tree.end())

    const sections = sectionsOf(tree.elements())

    if (journalEntryBytes(sections) > maxSectionsBytes)
      return yield* tooComplex(`The page's section ids take more than ${maxSectionsBytes} bytes`)

    return sections
  })

import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Stream from 'effect/Stream'
import { readPageSections } from './page-sections'

const bytes = (html: string) => new TextEncoder().encode(html)

const read = (html: string) => readPageSections(Stream.make(bytes(html)))

const liveHeap = () => {
  Bun.gc(true)

  return process.memoryUsage().heapUsed
}

describe('readPageSections', () => {
  it.effect('lists no section written in a comment, a script string, a style, a template or a noscript', () =>
    Effect.gen(function* () {
      const page = yield* read(`<!doctype html>
        <!-- <section id="commented" data-changed></section> -->
        <style>/* <section id="styled"> */</style>
        <section id="shown">
          <script>const html = '<section id="scripted" data-changed></section>'</script>
          <!-- <p data-changed> -->
          <template><section id="templated"><p data-changed></p></section></template>
          <noscript><section id="unscripted" data-changed></section></noscript>
        </section>`)

      expect(page).toEqual({ ids: ['shown'], changed: [] })
    })
  )

  it.effect('marks a section changed by itself or anything inside it, and each section around it', () =>
    Effect.gen(function* () {
      const page = yield* read(`
        <section id="outer"><section id="inner"><ul><li><b data-changed="">new</b></ul></section></section>
        <SECTION ID="itself" DATA-CHANGED>new</SECTION>
        <section id="void"><img data-changed src="a.png"></section>
        <section id="same">data-changed <a title="data-changed">x</a></section>
        <p data-changed>outside</p>`)

      expect(page).toEqual({
        ids: ['outer', 'inner', 'itself', 'void', 'same'],
        changed: ['outer', 'inner', 'itself', 'void']
      })
    })
  )

  it.effect.each([
    {
      read: 'text of a script that writes a script',
      html: '<script><!-- document.write("<script></script><section id=x>") --></script><section id=a></section>',
      ids: ['a'],
      changed: []
    },
    {
      read: 'an end tag that closes nothing',
      html: '<span><section id=a></span><i data-changed></i></section>',
      ids: ['a'],
      changed: ['a']
    },
    {
      read: 'a misnested end tag',
      html: '<b><section id=a></b><i data-changed></i></section><section id=b></section>',
      ids: ['a', 'b'],
      changed: ['a']
    },
    {
      read: 'a template left open',
      html: '<section id=a><template></section><section id=b></section>',
      ids: ['a'],
      changed: []
    },
    {
      read: 'a CDATA mark outside SVG',
      html: '<![CDATA[ a > <section id=a></section> ]]>',
      ids: ['a'],
      changed: []
    },
    {
      read: 'sections a table moves in front of itself',
      html: '<table><tr><td><section id=cell></section></td></tr><section id=moved data-changed></section></table>',
      ids: ['moved', 'cell'],
      changed: ['moved']
    },
    {
      read: 'an attribute a second body tag adds',
      html: '<section id=a></section><body data-changed><section id=b></section>',
      ids: ['a', 'b'],
      changed: []
    }
  ])('reads $read as a browser does', ({ html, ids, changed }) =>
    Effect.gen(function* () {
      expect(yield* read(html)).toEqual({ ids, changed })
    })
  )

  it.effect('leaves out a section with no id, and reads an id as a browser does', () =>
    Effect.gen(function* () {
      const page = yield* read(
        '<section data-changed><section id=""></section><section id="a&amp;b"></section><section id="n\u0000l"></section>'
      )

      expect(page).toEqual({ ids: ['a&b', 'n\uFFFDl'], changed: [] })
    })
  )

  it.effect('reads a page however its bytes are split', () =>
    Effect.gen(function* () {
      const html = bytes('<!-- <section id="no"> --><section id="kø-😀"><i data-changed></i></section>')
      const page = yield* readPageSections(Stream.fromIterable(Array.from(html, byte => Uint8Array.of(byte))))

      expect(page).toEqual({ ids: ['kø-😀'], changed: ['kø-😀'] })
    })
  )

  it.effect.each([
    { holds: 'an inlined image', before: '<img src="data:image/png;base64,', after: '">' },
    { holds: 'text', before: '<p>', after: '</p>' },
    { holds: 'a comment', before: '<!--', after: '-->' }
  ])('reads $holds of 10 MiB in little more memory than it takes', ({ before, after }) =>
    Effect.gen(function* () {
      const chunk = bytes('A'.repeat(64 * 1024))
      const chunks = 160
      const empty = liveHeap()
      let held = 0

      const page = yield* readPageSections(
        Stream.make(bytes(`<section id="a">${before}`)).pipe(
          Stream.concat(Stream.fromIterable(Array.from({ length: chunks }, () => chunk))),
          Stream.concat(
            Stream.fromEffect(
              Effect.sync(() => {
                held = liveHeap() - empty

                return bytes(`${after}<i data-changed></i></section>`)
              })
            )
          )
        )
      )

      expect(page).toEqual({ ids: ['a'], changed: ['a'] })
      expect(held).toBeLessThan(3 * chunks * chunk.byteLength)
    })
  )

  it.effect('holds none of the text between two tags', () =>
    Effect.gen(function* () {
      const chunk = bytes('A'.repeat(64 * 1024))
      const chunks = 160
      const empty = liveHeap()
      let held = 0

      const page = yield* readPageSections(
        Stream.make(bytes('<section id="a"><p>')).pipe(
          Stream.concat(Stream.fromIterable(Array.from({ length: chunks }, () => chunk))),
          Stream.concat(
            Stream.fromEffect(
              Effect.sync(() => {
                held = liveHeap() - empty

                return bytes('</p><i data-changed></i></section>')
              })
            )
          )
        )
      )

      expect(page).toEqual({ ids: ['a'], changed: ['a'] })
      expect(held).toBeLessThan((chunks * chunk.byteLength) / 2)
    })
  )

  it.effect('holds only the reference under way of a page full of long ones', () =>
    Effect.gen(function* () {
      // Ends inside a reference, as every slice of the page then does.
      const reference = bytes(`${'0'.repeat(2_000)}65;&#${'0'.repeat(2_091)}`)
      const references = 2_560
      const empty = liveHeap()
      let held = 0

      const page = yield* readPageSections(
        Stream.make(bytes('<section id="a"><p>&#')).pipe(
          Stream.concat(Stream.fromIterable(Array.from({ length: references }, () => reference))),
          Stream.concat(
            Stream.fromEffect(
              Effect.sync(() => {
                held = liveHeap() - empty

                return bytes('65;</p><i data-changed></i></section>')
              })
            )
          )
        )
      )

      expect(page).toEqual({ ids: ['a'], changed: ['a'] })
      expect(held).toBeLessThan((references * reference.byteLength) / 2)
    })
  )

  it.effect('opens a formatting element with a long value again and again without another copy of it', () =>
    Effect.gen(function* () {
      const value = 'x'.repeat(100_000)
      const again = 2_000
      const empty = liveHeap()
      let held = 0

      const page = yield* readPageSections(
        Stream.make(bytes(`<section id="a"><p><b class="b" title="${value}">${'<p>text'.repeat(again)}`)).pipe(
          Stream.concat(
            Stream.fromEffect(
              Effect.sync(() => {
                held = liveHeap() - empty

                return bytes('<i data-changed></i></section>')
              })
            )
          )
        )
      )

      expect(page).toEqual({ ids: ['a'], changed: ['a'] })
      expect(held).toBeLessThan((again * value.length) / 4)
    })
  )

  it.effect('moves a formatting element with a long value again and again without reading it again', () =>
    Effect.gen(function* () {
      const misnested = `y${'<div>'.repeat(480)}${'</b>'.repeat(60)}${'</div>'.repeat(480)}`

      // Minutes when each move sorts and joins the value again, and a moment when it does not.
      const page = yield* read(
        `<section id="a"><i><i><i><b data-changed x="${'x'.repeat(4 * 1024 * 1024)}">${misnested.repeat(40)}</section>`
      )

      expect(page).toEqual({ ids: ['a'], changed: ['a'] })
    })
  )

  it.effect('reads the markup after a reference for two characters, wherever in the page it is', () =>
    Effect.gen(function* () {
      for (let spaces = 3_000; spaces < 5_200; spaces += 50) {
        const page = yield* read(
          `<div>${'x'.repeat(3_000)}</div><p>${' '.repeat(spaces)}&fjlig;<section id="a"></section><section id="b"></section>`
        )

        expect(page).toEqual({ ids: ['a', 'b'], changed: [] })
      }
    })
  )

  it.effect('reads an id longer than the slices a page is read in, whole', () =>
    Effect.gen(function* () {
      const id = `${'kø-😀'.repeat(3_000)}&`
      const page = yield* read(`<section id="${id.replace('&', '&amp;')}" title="${id}"></section><section>`)

      expect(page).toEqual({ ids: [id], changed: [] })
    })
  )

  it.effect.each([
    { read: 'spaces after the line feed a pre skips', html: '<pre>\n  </pre>' },
    { read: 'text after nulls and spaces in a table', html: `<table>${' \u0000'.repeat(5)}x</table>` }
  ])('opens a formatting element again for $read', ({ html }) =>
    Effect.gen(function* () {
      const page = yield* read(`<p><b data-changed></p><section id="a">${html}</section>`)

      expect(page).toEqual({ ids: ['a'], changed: ['a'] })
    })
  )

  it.effect.each([
    { differ: 'differ', classes: [1, 2, 3, 4], changed: ['a'] },
    { differ: 'are the same', classes: [1, 1, 1, 1], changed: [] }
  ])(
    'opens again as many formatting elements as a browser does when their attributes $differ',
    ({ classes, changed }) =>
      Effect.gen(function* () {
        const opened = classes.map(name => `<b data-changed class="${name}">`).join('')
        const page = yield* read(`<p>${opened}</p></b></b></b><section id="a">text</section>`)

        expect(page).toEqual({ ids: ['a'], changed })
      })
  )

  it.effect(
    'refuses a page nested too deeply, with too many elements or attributes, too long a name or character reference, or with more ids than a Step may return',
    () =>
      Effect.gen(function* () {
        expect(yield* Effect.flip(read('<p>'.repeat(1_000_001)))).toMatchObject({ code: 'run_file_page_too_complex' })
        expect(
          yield* Effect.flip(read(`<p ${Array.from({ length: 300_000 }, (_, index) => `a${index}`).join(' ')}>`))
        ).toMatchObject({ code: 'run_file_page_too_complex' })
        expect(yield* Effect.flip(read(`<p ${'a'.repeat(70_000)}>`))).toMatchObject({
          code: 'run_file_page_too_complex'
        })
        expect(yield* Effect.flip(read(`<${'a'.repeat(70_000)}>`))).toMatchObject({ code: 'run_file_page_too_complex' })
        expect(yield* Effect.flip(read(`&#${'0'.repeat(100_000)}65;`))).toMatchObject({
          code: 'run_file_page_too_complex'
        })
        expect(yield* Effect.flip(read('<div>'.repeat(100_000)))).toMatchObject({ code: 'run_file_page_too_complex' })
        expect(yield* Effect.flip(read(`<section id="${'x'.repeat(100)}"></section>`.repeat(2_000)))).toMatchObject({
          code: 'run_file_page_too_complex'
        })
      })
  )
})

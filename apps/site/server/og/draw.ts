import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { brow, dogParts, earGapWidth, eye, mark, word, wordBall, wordBox } from '@kitman/brand/dog'
import { Resvg, type ResvgRenderOptions } from '@resvg/resvg-js'
import { site } from '#shared/site'

export type SharedPage = { readonly path: string; readonly title: string; readonly description: string }

const size = { width: 1200, height: 630 }

// The same colours as packages/brand/src/colors.css, which an image cannot read.
const color = {
  ink: '#10182b',
  white: '#fff',
  mint: '#92f1cf',
  ground: '#5fd9ae',
  leaf: '#1e8f6b',
  moss: '#0b6b55',
  ball: '#ff5a3c',
  butter: '#ffe27a',
  butterGround: '#f2c845',
  gold: '#f6a62b'
}

type Look = {
  readonly field: string
  readonly ground: string
  readonly text: string
  /** Kitman in its golden coat. */
  readonly night: boolean
  /** Sitting with its ball, or leaping. */
  readonly sits: boolean
}

const looks = {
  site: { field: color.mint, ground: color.ground, text: color.ink, night: false, sits: false },
  docs: { field: color.butter, ground: color.butterGround, text: color.ink, night: false, sits: true },
  changelog: { field: color.ink, ground: color.leaf, text: color.white, night: true, sits: false }
} satisfies Record<string, Look>

const lookOf = (path: string): Look => {
  if (path === '/changelog') return looks.changelog

  return path === '/docs' || path.startsWith('/docs/') ? looks.docs : looks.site
}

const escaped = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')

type Typeface = { readonly family: string; readonly weight: number; readonly spacing: number }

const display: Typeface = { family: 'Gabarito', weight: 900, spacing: -0.05 }

const body: Typeface = { family: 'Public Sans', weight: 600, spacing: 0 }

const write = (text: string, face: Typeface, at: { readonly x: number; readonly y: number; readonly size: number }) =>
  `<text x="${at.x}" y="${at.y}" font-family="${face.family}" font-weight="${face.weight}" font-size="${at.size}" letter-spacing="${face.spacing * at.size}">${escaped(text)}</text>`

/** Left edge and width of a line set at 1 px. */
type Line = { readonly text: string; readonly left: number; readonly width: number }

const measurer = (font: ResvgRenderOptions['font']) => {
  const known = new Map<string, Line>()

  return (text: string, face: Typeface): Line => {
    const key = `${face.family}:${text}`
    const before = known.get(key)

    if (before !== undefined) return before

    const box = new Resvg(
      `<svg xmlns="http://www.w3.org/2000/svg" width="9000" height="300">${write(text, face, { x: 100, y: 200, size: 100 })}</svg>`,
      { font }
    ).getBBox()

    if (box === undefined) throw new Error(`The share image's font drew nothing for "${text}"`)
    const line = { text, left: (box.x - 100) / 100, width: box.width / 100 }
    known.set(key, line)

    return line
  }
}

type Measure = ReturnType<typeof measurer>

/** Words set in lines no wider than `width`, or nothing when a word alone is wider. */
const wrap = (
  text: string,
  face: Typeface,
  type: { readonly size: number; readonly width: number },
  measure: Measure
) => {
  const lines: Line[] = []

  for (const next of text.split(/\s+/u)) {
    const last = lines.at(-1)
    const longer = last === undefined ? undefined : measure(`${last.text} ${next}`, face)

    if (longer !== undefined && longer.width * type.size <= type.width) lines[lines.length - 1] = longer
    else {
      const alone = measure(next, face)

      if (alone.width * type.size > type.width) return undefined
      lines.push(alone)
    }
  }

  return lines
}

const left = 60

const textWidth = 630

const small = { size: 32, width: textWidth, leading: 42, lines: 3 }

/** As many whole sentences of the description as fit, which may be none. */
const summary = (description: string, measure: Measure) => {
  const sentences = description.match(/[^.?!]+[.?!]+(?=\s|$)|[^.?!]+$/gu) ?? []

  for (let count = sentences.length; count > 0; count -= 1) {
    const lines = wrap(sentences.slice(0, count).join('').trim(), body, small, measure)

    if (lines !== undefined && lines.length <= small.lines) return lines
  }

  return []
}

/** The room between the wordmark and the ground. */
const room = { top: 140, bottom: 508 }

const capital = 0.7

const leading = 0.86

/** From the title's last baseline to its summary, clear of a hanging p or y. */
const gapUnder = (type: number) => 12 + 0.2 * type

/** The title as big as it goes with the summary under it. */
const headline = (title: string, under: readonly Line[], measure: Measure) => {
  for (let type = 216; type >= 60; type -= 4) {
    // The full stop, Kitman's ball, comes after the last word.
    const lines = wrap(title, display, { size: type, width: textWidth - 0.2 * type }, measure)

    if (lines === undefined) continue
    const below = under.length === 0 ? 0 : gapUnder(type) + under.length * small.leading
    const height = (capital + (lines.length - 1) * leading) * type + below

    if (height <= room.bottom - room.top) return { type, lines, top: room.top + (room.bottom - room.top - height) / 2 }
  }

  throw new Error(`"${title}" is too long for a share image`)
}

const setHeadline = (lines: readonly Line[], type: number, first: number, dot: boolean) => {
  const rows = lines.map((line, row) =>
    write(line.text, display, { x: left - line.left * type, y: first + row * leading * type, size: type })
  )

  const last = lines.at(-1)

  if (last !== undefined && dot)
    rows.push(
      `<circle cx="${left + (last.width + 0.1) * type}" cy="${first + ((lines.length - 1) * leading - 0.1) * type}" r="${0.1 * type}" fill="${color.ball}"/>`
    )

  return rows.join('')
}

const part = (outline: string, fill: string) => `<path d="${outline}" fill="${fill}"/>`

/** Kitman, `width` wide, its feet at `bottom`. Leaping, its parts turn as they do on the site. */
const dog = (look: Look, place: { readonly x: number; readonly bottom: number; readonly width: number }) => {
  const coat = look.night ? color.butter : color.ink
  const scale = place.width / 88

  const turn = (angle: number, x: number, y: number, inside: string) =>
    `<g transform="rotate(${look.sits ? 0 : angle} ${x} ${y})">${inside}</g>`

  const parts = [
    turn(-13, 10, 52, part(dogParts.tail, coat) + part(dogParts.tip, color.white)),
    turn(-20, 27, 35, part(dogParts.leg, coat) + part(dogParts.sock, color.gold) + part(dogParts.toe, color.white)),
    look.sits ? `<circle cx="46.5" cy="32" r="8" fill="${color.ball}"/>` : '',
    part(dogParts.stem, coat),
    part(dogParts.snout, coat),
    part(dogParts.cheek, color.gold),
    part(look.night ? dogParts.rim : dogParts.muzzle, color.white),
    part(dogParts.nose, color.ink),
    `<circle cx="${brow.x}" cy="${brow.y}" r="${brow.r}" fill="${color.gold}"/>`,
    `<circle cx="${eye.x}" cy="${eye.y}" r="${eye.r}" fill="${look.field}"/>`,
    turn(
      44,
      17,
      6.5,
      `<path d="${dogParts.gap}" fill="none" stroke="${look.field}" stroke-width="${earGapWidth}" stroke-linecap="round" stroke-linejoin="round"/>${part(dogParts.ear, coat)}`
    )
  ]

  return `<g transform="translate(${place.x} ${size.height - place.bottom - 60 * scale}) scale(${scale}) translate(26 0)">${turn(-17, 32, 58.3, parts.join(''))}</g>`
}

const wordmark = (ink: string) => {
  const scale = 50 / wordBox.height

  return `<g transform="translate(${left} 52) scale(${scale}) translate(${-wordBox.x} ${-wordBox.y})"><path d="${mark}" fill="${ink}" fill-rule="evenodd"/>${part(word, ink)}<circle cx="${wordBall.x}" cy="${wordBall.y}" r="${wordBall.r}" fill="${color.ball}"/></g>`
}

/** The ball's way from the headline to where Kitman leaps for it. */
const throwPath = (from: readonly [number, number], to: readonly [number, number], fill: string) => {
  const dots = Array.from({ length: 11 }, (_, index) => {
    const k = (index + 1) / 12
    const x = from[0] + (to[0] - from[0]) * k
    const y = (1 - k) ** 2 * from[1] + 2 * (1 - k) * k * 30 + k ** 2 * to[1]

    return `<circle cx="${x}" cy="${y}" r="${4 + 0.4 * index}" fill="${fill}"/>`
  })

  return `${dots.join('')}<circle cx="1137" cy="229" r="33" fill="${color.ball}"/>`
}

const scene = (page: SharedPage, look: Look, measure: Measure) => {
  const home = page.path === '/'
  const footer = { y: 597, size: 30 }
  const address = site.url.replace('https://', '')

  const line = (text: string, x: 'start' | 'end') =>
    write(text, body, {
      x: x === 'start' ? left : size.width - left - measure(text, body).width * footer.size,
      ...footer
    })

  if (home)
    return [
      throwPath([640, 400], [1096, 218], color.leaf),
      setHeadline([measure('Throw it', display), measure('a task', display)], 184, 309, true),
      dog(look, { x: 752, bottom: 118, width: 372 }),
      line('It fetches a pull request.', 'start'),
      line(address, 'end')
    ]

  const under = summary(page.description, measure)
  const { type, lines, top } = headline(page.title, under, measure)
  const first = top + capital * type
  const start = first + (lines.length - 1) * leading * type + gapUnder(type) + small.size

  return [
    setHeadline(lines, type, first, !/[.?!]$/u.test(page.title)),
    ...under.map((text, row) => write(text.text, body, { x: left, y: start + row * small.leading, size: small.size })),
    look.sits
      ? dog(look, { x: 742, bottom: 80, width: 400 })
      : `${dog(look, { x: 800, bottom: 118, width: 330 })}<circle cx="1140" cy="196" r="30" fill="${color.ball}"/>`,
    line(`${address}${page.path}`, 'start')
  ]
}

const docsLabel = `<g fill="${color.moss}">${write('Docs', display, { x: 292, y: 96, size: 46 })}</g>`

/** A page's share image, as a PNG. */
export const drawShareImage = (page: SharedPage, fonts: string) => {
  const fontFiles = ['gabarito-black.ttf', 'public-sans-semibold.ttf'].map(file => join(fonts, file))

  // Without its fonts it would draw a card with no words, and say nothing.
  for (const file of fontFiles) if (!existsSync(file)) throw new Error(`The share images' font ${file} is missing`)

  const font = { loadSystemFonts: false, fontFiles }
  const look = lookOf(page.path)

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${size.height}" fill="${look.text}">`,
    `<rect width="${size.width}" height="${size.height}" fill="${look.field}"/>`,
    `<rect y="538" width="${size.width}" height="92" fill="${look.ground}"/>`,
    wordmark(look.text),
    look.sits ? docsLabel : '',
    ...scene(page, look, measurer(font)),
    '</svg>'
  ].join('')

  return new Resvg(svg, { font }).render().asPng()
}

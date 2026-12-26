import { brow, dogParts, earGapWidth, eye, mark, markSmall, word, wordBall } from './dog'

/** The colours of `colors.css` the logo files are drawn in. */
export const colors = {
  ink: '#10182b',
  mint: '#92f1cf',
  ball: '#ff5a3c',
  butter: '#ffe27a',
  gold: '#f6a62b',
  white: '#fff'
} as const

const file = (viewBox: string, name: string, drawing: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" role="img" aria-label="${name}">${drawing}</svg>\n`

const filled = (outline: string, color: string) => `<path fill="${color}" d="${outline}"/>`

const holed = (outline: string, color: string) => `<path fill="${color}" fill-rule="evenodd" d="${outline}"/>`

const circle = (at: { readonly x: number; readonly y: number; readonly r: number }, color: string) =>
  `<circle cx="${at.x}" cy="${at.y}" r="${at.r}" fill="${color}"/>`

/** The wordmark in one ink, its ball in another. */
const logo = (ink: string, ball: string) =>
  file('3 2.7 248 56.6', 'Kitman', holed(mark, ink) + filled(word, ink) + circle(wordBall, ball))

/** Kitman in its coat. Its eye and the line round its ear are holes, so they take the colour it stands on. */
const dog = (look: {
  readonly on: string
  readonly night?: boolean
  readonly tail?: boolean
  readonly ball?: boolean
}) => {
  const coat = look.night === true ? colors.butter : colors.ink

  return [
    look.tail === true ? filled(dogParts.tail, coat) + filled(dogParts.tip, colors.white) : '',
    filled(dogParts.leg, coat) + filled(dogParts.sock, colors.gold) + filled(dogParts.toe, colors.white),
    look.ball === true ? circle({ x: 46.5, y: 32, r: 8 }, colors.ball) : '',
    filled(dogParts.stem, coat) + filled(dogParts.snout, coat) + filled(dogParts.cheek, colors.gold),
    filled(look.night === true ? dogParts.rim : dogParts.muzzle, colors.white) + filled(dogParts.nose, colors.ink),
    circle(brow, colors.gold) + circle(eye, look.on),
    `<path d="${dogParts.gap}" fill="none" stroke="${look.on}" stroke-width="${earGapWidth}" stroke-linecap="round" stroke-linejoin="round"/>`,
    filled(dogParts.ear, coat)
  ].join('')
}

/** A drawing of 64 by 64 on a mint tile with this corner, scaled about its middle. */
const tile = (name: string, corner: number, scale: number, drawing: string) => {
  const shift = Math.round((32 - 32 * scale) * 100) / 100

  return file(
    '0 0 64 64',
    name,
    `<rect width="64" height="64" rx="${corner}" fill="${colors.mint}"/><g transform="translate(${shift} ${shift}) scale(${scale})">${drawing}</g>`
  )
}

const needsYou = 'Kitman, with something for you'

const head = dog({ on: colors.mint })

const headWithBall = dog({ on: colors.mint, ball: true })

/** Every logo file, by name. */
export const logoFiles = {
  'kitman-logo': logo(colors.ink, colors.ball),
  'kitman-logo-white': logo(colors.white, colors.ball),
  'kitman-logo-on-coral': logo(colors.ink, colors.white),
  'kitman-logo-black': logo('#000', '#000'),
  'kitman-mark': file('0 0 64 64', 'Kitman', holed(mark, colors.ink)),
  'kitman-mark-white': file('0 0 64 64', 'Kitman', holed(mark, colors.white)),
  'kitman-dog': file('-26 0 88 60', 'Kitman, a golden mountain dog', dog({ on: colors.mint, tail: true, ball: true })),
  'kitman-dog-night': file(
    '-26 0 88 60',
    'Kitman, a golden mountain dog',
    dog({ on: colors.ink, night: true, tail: true, ball: true })
  ),
  'kitman-icon': tile('Kitman', 15, 0.74, head),
  'kitman-icon-needs-you': tile(needsYou, 15, 0.74, headWithBall)
} as const

/** Icons for places that cut their own corners, and for the browser tab, where Kitman is one ink. */
export const iconFiles = {
  square: tile('Kitman', 0, 0.74, head),
  maskable: tile('Kitman', 0, 0.62, head),
  badge: logoFiles['kitman-mark-white'],
  tab: tile('Kitman', 14, 0.86, holed(markSmall, colors.ink)),
  tabNeedsYou: tile(needsYou, 14, 0.86, headWithBall)
} as const

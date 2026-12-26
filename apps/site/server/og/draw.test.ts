import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import { drawShareImage } from './draw'

const fonts = fileURLToPath(new URL('.', import.meta.url))

const page = { path: '/pricing', title: 'Pricing', description: 'Free in the beta.' }

/** A PNG's width and height are at a fixed place in its head. */
const sizeOf = (png: Buffer) => [png.readUInt32BE(16), png.readUInt32BE(20)]

describe('drawShareImage', () => {
  test('is 1200 by 630 for every look, however long the title', () => {
    const title = 'Everything a very long title could say about handing work to agents'

    for (const path of ['/', '/pricing', '/changelog', '/docs/loops/build'])
      expect(sizeOf(drawShareImage({ ...page, path, title }, fonts))).toEqual([1200, 630])
  })

  test('refuses to draw a card without words', () => {
    expect(() => drawShareImage(page, '/nowhere')).toThrow('gabarito-black.ttf is missing')
    expect(() => drawShareImage({ ...page, title: 'Donaudampfschifffahrtsgesellschaft'.repeat(3) }, fonts)).toThrow(
      'too long'
    )
  })
})

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, test } from 'vitest'
import { colors, logoFiles } from './logo'

const root = path.resolve(import.meta.dirname, '../../..')

const read = (file: string) => readFileSync(path.join(root, file), 'utf8')

describe('the logo files', () => {
  test('are the ones the outlines draw (after a change, run bun run --filter @kitman/brand generate:logos)', () => {
    const saved = (folder: string) =>
      Object.fromEntries(Object.keys(logoFiles).map(name => [name, read(`${folder}/${name}.svg`)]))

    expect(saved('logos')).toEqual(logoFiles)
    expect(saved('apps/site/public/brand')).toEqual(logoFiles)
  })

  test('use the colours of colors.css', () => {
    const css = read('packages/brand/src/colors.css')

    for (const [name, color] of Object.entries(colors)) expect(css).toContain(`--${name}: ${color};`)
  })
})

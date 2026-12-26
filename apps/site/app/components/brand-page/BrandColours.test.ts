import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

const shown = [...read('./BrandColours.vue').matchAll(/name: '(\w+)', hex: '(#\w+)'/g)].map(([, name, hex]) => [
  name?.toLowerCase(),
  hex?.toLowerCase()
])

const ours = new Map(
  [...read('../../../../../packages/brand/src/colors.css').matchAll(/--([\w-]+): (#\w+);/g)].map(([, name, hex]) => [
    name,
    hex?.length === 4 ? hex.replaceAll(/[^#]/g, '$&$&') : hex
  ])
)

it('shows the colours the site is painted in', () => {
  expect(shown).toHaveLength(13)

  for (const [name, hex] of shown) expect(ours.get(name)).toBe(hex)
})

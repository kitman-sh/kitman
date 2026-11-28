import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const source = readFileSync(new URL('./GlobalSearchDialog.vue', import.meta.url), 'utf8')

describe('global search dialog layout', () => {
  test('centers the native dialog in both axes', () => {
    expect(source).toMatch(/<dialog[\s\S]*?class="[^"]*\bm-auto\b[^"]*"/)
  })
})

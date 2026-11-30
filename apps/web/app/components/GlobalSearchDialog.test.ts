import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const source = readFileSync(new URL('./GlobalSearchDialog.vue', import.meta.url), 'utf8')

describe('global search dialog layout', () => {
  test('centers the native dialog in both axes', () => {
    expect(source).toMatch(/<dialog[\s\S]*?class="[^"]*\bm-auto\b[^"]*"/)
  })

  test('loads more results as the end of the list scrolls into view, not by a button', () => {
    expect(source).not.toContain('Load more results')
    expect(source).toMatch(/useIntersectionObserver\(\s*moreRef,[\s\S]*?root: resultsRef/)
    expect(source).toMatch(/<div v-else-if="globalSearch.hasNextPage.value" ref="more"/)
    expect(source).toMatch(/watchEffect\(\(\) => \{\s*if \(\s*!loadsMoreResults\(/)
    expect(source).toMatch(/watch\(moreRef, element => \{\s*if \(element !== null\) return\s*moreInView.value = false/)
  })
})

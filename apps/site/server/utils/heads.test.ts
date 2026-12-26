import { expect, test } from 'vitest'
import { headIn } from './heads'

test("reads a page's title and description from its HTML", () => {
  const html =
    '<head><title>Q&amp;A · Kitman</title><meta name="description" content="What &quot;Build&quot; does, and what it doesn&#39;t."></head>'

  expect(headIn(html)).toEqual({ title: 'Q&A', description: 'What "Build" does, and what it doesn\'t.' })
  expect(headIn('<title>Alone</title>')).toBeUndefined()
})

import { expect, test } from 'vitest'
import { markdownTwin, twinPath } from './guides'

test('a twin has no front matter and no blocks, and its links are whole', () => {
  const guide = [
    '---',
    'title: Build',
    '---',
    '',
    '# Build',
    '',
    '::cards',
    '- [Tasks](/docs/use/tasks) and [their order](/docs/use/tasks#order)',
    '::',
    '',
    'All [docs](/docs), the [Kits](/kits) and [GitHub](https://github.com).',
    ''
  ].join('\n')

  expect(markdownTwin(guide)).toBe(
    [
      '# Build',
      '',
      '- [Tasks](https://kitman.sh/docs/use/tasks.md) and [their order](https://kitman.sh/docs/use/tasks.md#order)',
      '',
      'All [docs](https://kitman.sh/docs.md), the [Kits](https://kitman.sh/kits) and [GitHub](https://github.com).',
      ''
    ].join('\n')
  )
})

test("the docs' front page has its twin beside the folder", () => {
  expect([twinPath(''), twinPath('loops/build')]).toEqual(['/docs.md', '/docs/loops/build.md'])
})

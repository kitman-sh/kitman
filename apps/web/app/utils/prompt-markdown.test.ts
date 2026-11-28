import { describe, expect, test } from 'vitest'
import { inlineMarkdown, promptMarkdown } from './prompt-markdown'

describe('promptMarkdown', () => {
  test('reads context paragraphs, a list and the decision as blocks', () => {
    expect(promptMarkdown('The **checks** pass.\n\n- one\n- `two`\n\nShip it?')).toEqual([
      {
        kind: 'paragraph',
        children: [
          { kind: 'text', text: 'The ' },
          { kind: 'strong', children: [{ kind: 'text', text: 'checks' }] },
          { kind: 'text', text: ' pass.' }
        ]
      },
      { kind: 'list', ordered: false, items: [[{ kind: 'text', text: 'one' }], [{ kind: 'code', text: 'two' }]] },
      { kind: 'paragraph', children: [{ kind: 'text', text: 'Ship it?' }] }
    ])
  })

  test('keeps a fenced block as code, and reads headings, numbered lists and quotes', () => {
    expect(promptMarkdown('## Context\n```\n<b>x</b>\n```\n1. a\n2) b\n> quoted')).toEqual([
      { kind: 'heading', children: [{ kind: 'text', text: 'Context' }] },
      { kind: 'code', text: '<b>x</b>' },
      { kind: 'list', ordered: true, items: [[{ kind: 'text', text: 'a' }], [{ kind: 'text', text: 'b' }]] },
      { kind: 'quote', children: [{ kind: 'text', text: 'quoted' }] }
    ])
  })

  test('keeps single line breaks inside a paragraph', () => {
    expect(promptMarkdown('one\ntwo')).toEqual([
      { kind: 'paragraph', children: [{ kind: 'text', text: 'one' }, { kind: 'break' }, { kind: 'text', text: 'two' }] }
    ])
  })
})

describe('inlineMarkdown', () => {
  test('links only to web and in-app addresses; any other link stays text', () => {
    expect(inlineMarkdown('[docs](https://kitman.sh/docs) [run](/runs/1) [bad](javascript:alert(1))')).toEqual([
      { kind: 'link', href: 'https://kitman.sh/docs', children: [{ kind: 'text', text: 'docs' }] },
      { kind: 'text', text: ' ' },
      { kind: 'link', href: '/runs/1', children: [{ kind: 'text', text: 'run' }] },
      { kind: 'text', text: ' ' },
      { kind: 'text', text: 'bad' },
      { kind: 'text', text: ')' }
    ])
  })

  test('links a bare address without its closing punctuation, and keeps HTML as text', () => {
    expect(inlineMarkdown('See https://kitman.sh/a. <img src=x onerror=alert(1)>')).toEqual([
      { kind: 'text', text: 'See ' },
      { kind: 'link', href: 'https://kitman.sh/a', children: [{ kind: 'text', text: 'https://kitman.sh/a' }] },
      { kind: 'text', text: '. <img src=x onerror=alert(1)>' }
    ])
  })

  test('keeps an address used as a link label as text, so links never nest', () => {
    expect(inlineMarkdown('See [https://a.com](https://b.com) now')).toEqual([
      { kind: 'text', text: 'See ' },
      { kind: 'link', href: 'https://b.com', children: [{ kind: 'text', text: 'https://a.com' }] },
      { kind: 'text', text: ' now' }
    ])
  })

  test('reads emphasis without taking underscores inside words', () => {
    expect(inlineMarkdown('*why* and snake_case_name')).toEqual([
      { kind: 'em', children: [{ kind: 'text', text: 'why' }] },
      { kind: 'text', text: ' and snake_case_name' }
    ])
  })
})

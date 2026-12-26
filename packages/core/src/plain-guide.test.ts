import { describe, expect, test } from 'vitest'
import { plainGuide } from './plain-guide'

describe('a guide as plain Markdown', () => {
  test('shows each way under its own label', () => {
    const guide = [
      '## Start it',
      '',
      '::ways',
      '#web',
      'Press it.',
      '',
      '#terminal',
      '```sh',
      'kitman',
      '```',
      '',
      '#agent',
      '> Start it.',
      '::',
      '',
      'Done.'
    ]

    expect(plainGuide(guide.join('\n'))).toBe(
      [
        '## Start it',
        '',
        '**On the web**',
        '',
        'Press it.',
        '',
        '**In a terminal**',
        '',
        '```sh',
        'kitman',
        '```',
        '',
        '**With your agent**',
        '',
        '> Start it.',
        '',
        'Done.'
      ].join('\n')
    )
  })

  test('keeps what other blocks hold, and leaves out comments', () => {
    expect(plainGuide('<!-- Generated. -->\n\n::cards\n- [Build](/docs/loops/build) Builds.\n::\n')).toBe(
      '\n- [Build](/docs/loops/build) Builds.\n'
    )
  })

  test('leaves code as it is', () => {
    const code = '```md\n::ways\n#web\n::\n```'

    expect(plainGuide(code)).toBe(code)
  })
})

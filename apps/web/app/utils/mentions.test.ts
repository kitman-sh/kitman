import { describe, expect, test } from 'vitest'
import { insertMention, mentionQueryAt, showMentions } from './mentions'

describe('mentions', () => {
  test('finds the name being typed after an @ that starts a word', () => {
    expect(mentionQueryAt('Ask @Ad', 7)).toEqual({ start: 4, query: 'Ad' })
    expect(mentionQueryAt('@', 1)).toEqual({ start: 0, query: '' })
    expect(mentionQueryAt('mail me@example', 15)).toBeUndefined()
    expect(mentionQueryAt('Ask @Ada now', 12)).toBeUndefined()
  })

  test('replaces what was typed with the mention, and puts the caret after it', () => {
    expect(insertMention('Ask @Ad please', { start: 4, caret: 7 }, { id: 'user-1', name: 'Ada' })).toEqual({
      text: 'Ask [@ id="user-1" label="Ada"]  please',
      caret: 32
    })
  })

  test('shows a mention as the person’s name', () => {
    expect(showMentions('Over to [@ id="user-1" label="Ada"], thanks')).toBe('Over to @Ada, thanks')
  })
})

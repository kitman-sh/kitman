import { describe, expect, test } from '@effect/vitest'
import { firstSentence } from './decision-inbox'

describe('firstSentence', () => {
  test('returns the first sentence with collapsed whitespace', () => {
    expect(firstSentence('Should we ship now?\nIt passed all checks.')).toBe('Should we ship now?')
    expect(firstSentence('  Keep the sidebar.   Remove the drawer.')).toBe('Keep the sidebar.')
    expect(firstSentence('Deploy right away! Wait for QA?')).toBe('Deploy right away!')
  })

  test('returns the full trimmed text when there is no sentence terminator', () => {
    expect(firstSentence('  Choose a layout\n  for the queue  ')).toBe('Choose a layout for the queue')
    expect(firstSentence('   ')).toBe('')
  })
})

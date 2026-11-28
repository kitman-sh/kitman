import { describe, expect, test } from 'vitest'
import { shownLog } from './step-checks'

describe('shownLog', () => {
  const files = [
    { id: 'first', name: 'test.log' },
    { id: 'report', name: 'junit.xml' },
    { id: 'again', name: 'rerun-test.log' }
  ]

  test('links the log of the run the evidence shows, the first its file ids hold', () => {
    expect(shownLog({ name: 'test', fileIds: ['again', 'first'] }, files)?.id).toBe('again')
    expect(shownLog({ name: 'test', fileIds: ['report', 'first', 'again'] }, files)?.id).toBe('first')
  })

  test('links none when the evidence keeps no log of its own', () => {
    expect(shownLog({ name: 'test', fileIds: ['report'] }, files)).toBeUndefined()
    expect(shownLog({ name: 'lint', fileIds: ['first', 'again'] }, files)).toBeUndefined()
  })
})

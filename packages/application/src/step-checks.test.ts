import { describe, expect, test } from 'vitest'
import { missingLog, shownLog } from './step-checks'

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

describe('missingLog', () => {
  const file = { id: 'log', name: 'test.log', reason: null, removedBy: null, refusedLimit: null, refusedActual: null }

  test('says the quota refused the log, with its numbers', () => {
    const refused = {
      ...file,
      status: 'refused',
      reason: 'quota',
      refusedLimit: 10 * 1024 ** 3,
      refusedActual: 10 * 1024 ** 3 + 1
    }

    expect(missingLog({ name: 'test', fileIds: [] }, [refused])).toBe(
      "Kitman did not keep its log: Over the Workspace's 10 GiB in all: it would hold 10 GiB."
    )
  })

  test('says a kept log was pruned, expired or removed', () => {
    const evidence = { name: 'test', fileIds: ['log'] }

    expect(missingLog(evidence, [{ ...file, status: 'removing', reason: 'pruned' }])).toBe(
      'Kitman expired its log to make room for newer Run Files once Workspace storage was full.'
    )
    expect(missingLog(evidence, [{ ...file, status: 'expired', reason: 'retention' }])).toBe(
      "Its log expired with the Workspace's retention for Run Files."
    )
    expect(missingLog(evidence, [{ ...file, status: 'removed', reason: 'not needed' }])).toBe('Its log was removed.')
  })

  test('says a log retention expired is expired while the worker still deletes it, unless a person removed it', () => {
    const evidence = { name: 'test', fileIds: ['log'] }

    expect(missingLog(evidence, [{ ...file, status: 'removing', reason: 'retention' }])).toBe(
      "Its log expired with the Workspace's retention for Run Files."
    )
    expect(missingLog(evidence, [{ ...file, status: 'removing', reason: 'retention', removedBy: 'Ana Ruiz' }])).toBe(
      'Its log was removed.'
    )
  })

  test('says why an upload of the log was not kept', () => {
    const evidence = { name: 'test', fileIds: [] }

    expect(missingLog(evidence, [{ ...file, status: 'rejected', reason: 'discarded' }])).toBe(
      'Kitman did not keep its log: its Run settled before the upload finished.'
    )
    expect(missingLog(evidence, [{ ...file, status: 'rejected', reason: 'mismatch' }])).toBe(
      'Kitman did not keep its log: the upload did not match what the Runner declared.'
    )
    expect(missingLog(evidence, [{ ...file, status: 'uploading' }])).toBe(
      'Kitman did not keep its log: its upload never finished.'
    )
  })

  test('reads the newest of several unkept uploads of the log', () => {
    expect(
      missingLog({ name: 'test', fileIds: [] }, [
        { ...file, id: 'newer', status: 'rejected', reason: 'mismatch' },
        { ...file, id: 'older', status: 'refused', reason: 'quota' }
      ])
    ).toBe('Kitman did not keep its log: the upload did not match what the Runner declared.')
  })

  test('says Kitman holds no log when the Runner never offered one', () => {
    expect(
      missingLog({ name: 'test', fileIds: [] }, [{ ...file, name: 'lint.log', status: 'refused', reason: 'quota' }])
    ).toBe('Kitman holds no log of it.')
  })
})

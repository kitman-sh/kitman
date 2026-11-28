import { describe, expect, test } from 'vitest'
import type { RunFileView } from './run-file'
import { runFileEvidence } from './run-file-evidence'

const file = (id: string, made: Partial<RunFileView> & Pick<RunFileView, 'madeBy' | 'step'>): RunFileView => ({
  id,
  runId: 'run_1',
  name: `${id}.png`,
  kind: 'image',
  contentType: 'image/png',
  byteSize: 10,
  sha256: 'a'.repeat(64),
  status: 'available',
  createdAt: '2026-10-26T10:00:00.000Z',
  ...made
})

describe('runFileEvidence', () => {
  test('never lists an agent screenshot as evidence, even when a check cites its id', () => {
    const screenshot = file('rf_agent', { madeBy: 'agent', step: 'implement' })

    const sorted = runFileEvidence({
      files: [screenshot],
      checks: [{ step: 'verify', name: 'test', fileIds: ['rf_agent'] }]
    })

    expect(sorted.recorded.flatMap(group => group.files)).toEqual([])
    expect(sorted.onScreen).toEqual([screenshot])
  })

  test('lists a check video under the check that recorded it', () => {
    const video = file('rf_video', { madeBy: 'check', step: 'verify', kind: 'video', verificationId: 'ver_1' })
    const log = file('rf_log', { madeBy: 'check', step: 'verify', kind: 'text', verificationId: 'ver_1' })

    const sorted = runFileEvidence({
      files: [log, video],
      checks: [
        { step: 'verify', name: 'lint', fileIds: ['rf_log'] },
        { step: 'verify', name: 'test', fileIds: ['rf_video'] }
      ]
    })

    expect(sorted.recorded).toEqual([
      { step: 'verify', check: 'lint', files: [log] },
      { step: 'verify', check: 'test', files: [video] }
    ])
  })

  test('shows a refused check file as missing evidence with its reason', () => {
    const refused = file('rf_big', { madeBy: 'check', step: 'verify', status: 'refused', reason: 'quota' })

    const sorted = runFileEvidence({ files: [refused], checks: [{ step: 'verify', name: 'test' }] })

    expect(sorted.recorded).toEqual([])
    expect(sorted.missing).toEqual([expect.objectContaining({ id: 'rf_big', step: 'verify', reason: 'quota' })])
  })

  test('keeps program files under the Step that kept them and leaves removed files out', () => {
    const report = file('rf_report', { madeBy: 'program', step: 'ship', kind: 'text' })
    const removed = file('rf_gone', { madeBy: 'program', step: 'ship', status: 'removed' })

    expect(runFileEvidence({ files: [report, removed], checks: [] }).kept).toEqual([{ step: 'ship', files: [report] }])
  })
})

import { defaultDecisionLimits, readDecision, type DeployFilesQuestion } from '@kitman/core'
import { toDate } from '@kitman/core/time'
import { describe, expect, test } from 'vitest'
import { approvesDeploy, deployApprovalDecision } from './deploy-approval-decision'

const asking = (paths: readonly string[], target = 'production'): DeployFilesQuestion => ({
  target,
  tag: 'v1.4.0',
  scriptTag: 'v1.4.0',
  approvedTag: 'v1.3.0',
  files: paths.map(path => ({
    path,
    approved: { tag: 'v1.3.0', status: 'read', hash: 'a'.repeat(40) },
    asked: { tag: 'v1.4.0', status: 'read', hash: 'b'.repeat(40) }
  })),
  adminsReadIt: true
})

const read = (question: DeployFilesQuestion, tableRows = defaultDecisionLimits.tableRows) => {
  const limits = { ...defaultDecisionLimits, tableRows }

  return readDecision(deployApprovalDecision(question, limits), { limits, now: toDate(0), humanOnly: true })
}

describe('the decision that approves a deploy', () => {
  test('keeps to the rows a Workspace allows, saying how many files it leaves out', () => {
    expect(read(asking(['a', 'b', 'c']), 2)).toMatchObject({
      decision: {
        blocks: [
          {
            rows: [
              ['a', 'Changed', 'aaaaaaaaaaaa at v1.3.0', 'bbbbbbbbbbbb at v1.4.0'],
              ['2 more', '', '', '']
            ]
          }
        ]
      }
    })
    expect(read(asking(['a', 'b']), 2)).toMatchObject({
      decision: { blocks: [{ rows: [['a'], ['b']].map(([path]) => expect.arrayContaining([path])) }] }
    })
  })

  test('opens for the longest Deploy Target name, with an action that fits a button', () => {
    expect(read(asking(['a'], 't'.repeat(100)))).toMatchObject({
      decision: { options: [{ action: `Deploy to ${'t'.repeat(49)}…` }, { action: 'Refuse' }] }
    })
  })

  test('takes no answer but those it offers, now or before the decision schema', () => {
    expect(['approve', 'refuse', 'Approve', 'Refuse', 'APPROVE', ''].map(approvesDeploy)).toEqual([
      true,
      false,
      true,
      false,
      undefined,
      undefined
    ])
  })
})

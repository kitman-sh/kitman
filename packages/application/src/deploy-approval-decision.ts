import type {
  DecisionDeclaration,
  DecisionLimits,
  DeployFileChange,
  DeployFilesQuestion,
  DeployFileVersion
} from '@kitman/core'

const approveOption = 'approve'

const refuseOption = 'refuse'

/** What each answer decides; the capitalized ones answer a Question asked before the decision schema. */
const approvals: ReadonlyMap<string, boolean> = new Map([
  [approveOption, true],
  [refuseOption, false],
  ['Approve', true],
  ['Refuse', false]
])

/** Whether an answer approves the deploy; undefined for one that neither approves nor refuses it. */
export const approvesDeploy = (answer: string) => approvals.get(answer)

const versionCell = (version: DeployFileVersion | undefined) => {
  if (version === undefined || version.status === 'unread') return ''

  return `${version.status === 'absent' ? 'none' : version.hash.slice(0, 12)} at ${version.tag}`
}

const changeCell = ({ approved, asked }: DeployFileChange, isFirst: boolean) => {
  if (asked === undefined) return 'No longer a deploy file'

  if (asked.status === 'unread') return `Kitman could not read it: ${asked.reason}`

  if (approved !== undefined) return 'Changed'

  return isFirst ? 'Never approved' : 'Not a deploy file before'
}

const filesTable = ({ files, approvedTag }: DeployFilesQuestion, mostRows: number) => {
  const shown = files.length <= mostRows ? files : files.slice(0, mostRows - 1)
  const left = files.length - shown.length

  return {
    kind: 'table' as const,
    columns: ['File', 'Change', 'Last approved', 'To approve'],
    rows: [
      ...shown.map(file => [
        file.path,
        changeCell(file, approvedTag === undefined),
        versionCell(file.approved),
        versionCell(file.asked)
      ]),
      ...(left === 0 ? [] : [[`${left} more`, '', '', '']])
    ]
  }
}

/** A person's approval of a deploy's files, as a decision within the Workspace's limits. */
export const deployApprovalDecision = (
  question: DeployFilesQuestion,
  limits: Pick<DecisionLimits, 'tableRows'>
): DecisionDeclaration => {
  const { target, files } = question
  const isUnread = files.some(({ asked }) => asked?.status === 'unread')
  const action = `Deploy to ${target}`

  return {
    options: [
      {
        id: approveOption,
        label: 'Approve',
        consequence: isUnread
          ? `Runs this deploy alone with the Secrets of ${target}, and the next one asks again.`
          : `Runs this deploy with the Secrets of ${target}, and later ones without asking while these files stay as they are.`,
        action: action.length > 60 ? `${action.slice(0, 59)}…` : action
      },
      {
        id: refuseOption,
        label: 'Refuse',
        consequence: 'Runs nothing, and the Deploy ends not deployed. The next deploy with these files asks again.',
        action: 'Refuse'
      }
    ],
    recommendation: {
      option: refuseOption,
      why: `${
        isUnread
          ? 'Kitman could not read every file, so it cannot tell what changed.'
          : `Kitman cannot tell whether these files are safe to run with the Secrets of ${target}.`
      } Refusing runs nothing, so approve only once you have read them.`
    },
    blocks: [filesTable(question, limits.tableRows)],
    kind: 'person_approval',
    unanswered: { waits: true }
  }
}

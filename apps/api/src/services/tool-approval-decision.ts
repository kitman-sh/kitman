import type { DecisionBody } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { publicOperationDescriptorByName } from '@kitman-sh/sdk/operations'
import type { CodeModeExecutionInteraction } from '@kitman/mcp'

/** The options of a tool approval, which its answers name. */
export const ToolApprovalOptions = ['allow', 'deny'] as const

export type ToolApprovalOption = (typeof ToolApprovalOptions)[number]

/** The operation's name, when it reads as one; never the call's arguments or results. */
export const toolNameOf = (interaction: CodeModeExecutionInteraction) => {
  const name = interaction.operationName

  return name !== undefined && /^[A-Za-z][\w.-]{0,119}$/.test(name) ? name : undefined
}

/** A short text of a call's details that does not read as a credential; undefined for any other. */
export const safeEvidenceValue = <ValueType>(value: ValueType) => {
  if (!RuntimeType.isString(value) || value.length < 1 || value.length > 200) return undefined

  return /(?:bearer\s+|sk-[a-z0-9_-]+|api[_-]?key|secret|token)/i.test(value) ? undefined : value
}

/** What the call would do, from the operation's own description and the name it sets, never its other arguments. */
const effectOf = (interaction: CodeModeExecutionInteraction) => {
  const policy = publicOperationDescriptorByName.get(interaction.operationName ?? '')?.approvalPolicy
  const newName = safeEvidenceValue(interaction.details?.newName) ?? safeEvidenceValue(interaction.details?.newSlug)

  return [
    policy?.mode === 'pause' ? policy.reason : 'Kitman holds it as an operation only a person may let through.',
    ...(newName === undefined ? [] : [`It sets the new name “${newName}”.`])
  ].join(' ')
}

/** A hosted MCP call waiting for a person, as a decision: whether an agent may run the tool it called. */
export const toolApprovalDecision = (interaction: CodeModeExecutionInteraction): DecisionBody => {
  const tool = toolNameOf(interaction)
  const shown = tool ?? 'the tool'
  const action = `Allow ${shown}`

  return {
    options: [
      {
        id: 'allow',
        label: 'Allow',
        consequence: `Runs ${shown} once for the agent that called it. ${effectOf(interaction)}`,
        action: action.length > 60 ? `${action.slice(0, 59)}…` : action
      },
      {
        id: 'deny',
        label: 'Deny',
        consequence: `Never runs ${shown}, and tells the agent it was refused. The same happens if nobody answers before it expires.`,
        action: 'Deny'
      }
    ],
    recommendation: {
      option: 'deny',
      why: 'Kitman cannot tell whether you expected this call. Denying changes nothing and the agent can call again, so allow it only if you did.'
    },
    kind: 'person_approval',
    unanswered: { waits: true }
  }
}

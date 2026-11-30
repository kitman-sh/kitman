import type { AuditEvent, Me } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { presentAuditEvent, type AuditPresentationLookup } from '~~/shared/types/audit-search'

export type AuditLogRow = {
  readonly id: string
  readonly who: string
  readonly did: string
  readonly on: string
  readonly when: string
  readonly link: string
}

const decisions = new Map([
  ['proposal_approved', 'Approved'],
  ['proposal_rejected', 'Rejected'],
  ['mcp_approval_approved', 'Approved'],
  ['mcp_approval_rejected', 'Rejected'],
  ['memory_approved', 'Approved'],
  ['memory_rejected', 'Rejected']
])

const text = (event: AuditEvent, key: string) => {
  const value = event.metadata[key]

  return RuntimeType.isString(value) && value.length > 0 ? value : undefined
}

const named = (kind: string, name: string | undefined, separator = ': ') =>
  name === undefined ? kind : `${kind}${separator}${name}`

/** The Tasks the events are on or name in their metadata, each once. */
export const auditTaskIds = (events: readonly AuditEvent[]): string[] => [
  ...new Set(
    events.flatMap(event => [
      ...(event.entityType === 'task' ? [event.entityId] : []),
      ...(RuntimeType.isString(event.metadata.taskId) ? [event.metadata.taskId] : [])
    ])
  )
]

export const auditLogRows = (
  events: readonly AuditEvent[],
  lookup: AuditPresentationLookup = {},
  me?: Me
): AuditLogRow[] =>
  events
    .toSorted((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
    .map(event => {
      const presented = presentAuditEvent(event, me, lookup)

      const on =
        event.entityType === 'proposal'
          ? named('Proposal', text(event, 'title'))
          : event.entityType === 'mcp_approval'
            ? named('MCP tool', text(event, 'tool'), ' ')
            : presented.targetLabel

      return {
        id: event.id,
        who: presented.actorLabel,
        did: decisions.get(event.action) ?? presented.actionLabel,
        on,
        when: event.createdAt,
        link: presented.targetLink
      }
    })

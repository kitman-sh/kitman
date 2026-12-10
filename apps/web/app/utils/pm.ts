import { kitmanRuntime, withApi } from './kitman-atoms'

export type PmSubjectRef = { readonly workspaceId: string; readonly kind: 'vision' | 'mission'; readonly id: string }

export const startPmAtom = kitmanRuntime.fn((subject: PmSubjectRef & { readonly idempotencyKey: string }) =>
  withApi(api =>
    subject.kind === 'vision'
      ? api.startVisionPm(subject.workspaceId, subject.id, { idempotencyKey: subject.idempotencyKey })
      : api.startMissionPm(subject.workspaceId, subject.id, { idempotencyKey: subject.idempotencyKey })
  )
)

export const stopPmAtom = kitmanRuntime.fn((subject: PmSubjectRef) =>
  withApi(api =>
    subject.kind === 'vision'
      ? api.stopVisionPm(subject.workspaceId, subject.id)
      : api.stopMissionPm(subject.workspaceId, subject.id)
  )
)

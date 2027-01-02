import { Atom } from '@effect/atom-vue'
import type { PmAction, PmShow, PmTokens } from '@kitman-sh/sdk/effect'
import type { EntityRef } from '@kitman/core'
import { narratedPmFactParts, pmFactDetails } from '@kitman/core/narration'
import * as RuntimeType from '@kitman/core/runtime-type'
import { missionPath } from '~~/shared/types/mission-copy'
import { taskPath } from '~~/shared/types/canonical-routes'
import { kitmanRuntime, taggedWith, withApi } from './kitman-atoms'
import { visionPath } from './visions'

export type PmSubjectRef = { readonly workspaceId: string; readonly kind: 'vision' | 'mission'; readonly id: string }

export const startPmAtom = kitmanRuntime.fn((subject: PmSubjectRef & { readonly idempotencyKey: string }) =>
  withApi(api =>
    subject.kind === 'vision'
      ? api.startVisionPm(subject.workspaceId, subject.id, { idempotencyKey: subject.idempotencyKey })
      : api.startMissionPm(subject.workspaceId, subject.id, { idempotencyKey: subject.idempotencyKey })
  )
)

export const requestProposalsAtom = kitmanRuntime.fn((vision: { readonly workspaceId: string; readonly id: string }) =>
  withApi(api => api.requestVisionPmProposals(vision.workspaceId, vision.id))
)

export const stopPmAtom = kitmanRuntime.fn((subject: PmSubjectRef) =>
  withApi(api =>
    subject.kind === 'vision'
      ? api.stopVisionPm(subject.workspaceId, subject.id)
      : api.stopMissionPm(subject.workspaceId, subject.id)
  )
)

const showPm = (subject: PmSubjectRef, cursor?: string) =>
  withApi(api =>
    subject.kind === 'vision'
      ? api.showVisionPm(subject.workspaceId, subject.id, cursor === undefined ? {} : { cursor })
      : api.showMissionPm(subject.workspaceId, subject.id, cursor === undefined ? {} : { cursor })
  )

/** Refreshes every PM panel once something they count changes. */
export const pmShowReactivity = 'pm-show'

/** A Vision's or Mission's PM, keyed `<workspaceId>:<kind>:<id>`: its state, first page of actions and spend. */
export const pmShowAtom = Atom.family((key: string) => {
  const [workspaceId = '', kind, id = ''] = key.split(':')

  return kitmanRuntime
    .atom(showPm({ workspaceId, kind: kind === 'vision' ? 'vision' : 'mission', id }))
    .pipe(taggedWith([pmShowReactivity]))
})

export const pmShowKey = (subject: PmSubjectRef) => `${subject.workspaceId}:${subject.kind}:${subject.id}`

/** A later page of the PM's actions. */
export const pmActionsPageAtom = kitmanRuntime.fn((page: PmSubjectRef & { readonly cursor: string }) =>
  showPm(page, page.cursor)
)

/** The page of what a PM action names; undefined when it has none or its reader may not open it. */
const entityPath = (ref: EntityRef) => {
  if (ref.name === null) return undefined

  switch (ref.kind) {
    case 'task':
      return taskPath(ref.key)
    case 'mission':
      return missionPath(ref.id)
    case 'vision':
      return visionPath(ref.id)
    case 'run':
      return `/runs/${encodeURIComponent(ref.id)}`
    case 'runner':
      return `/runners?runner=${encodeURIComponent(ref.id)}`
    default:
      return undefined
  }
}

/** An action as the panel tells it: a sentence, whose names link to their pages, the PM agent's own words, and the raw words behind it as details. */
export const pmActionWords = ({ fact, refs, reason, failure }: PmAction) => {
  const told = fact ?? { kind: 'legacy', text: reason }

  return {
    line: narratedPmFactParts({ fact: told, refs: refs ?? [] }).map(part =>
      RuntimeType.isString(part) ? { text: part, to: undefined } : { text: part.name, to: entityPath(part.ref) }
    ),
    said: told.kind === 'legacy' ? '' : reason,
    details: pmFactDetails(told, [reason, failure?.summary]).filter(detail => detail !== '')
  }
}

const tokenWords = (tokens: PmTokens) =>
  [tokens.input, tokens.output, tokens.cached]
    .map((count, index) => `${BigInt(count).toLocaleString('en-US')} ${['input', 'output', 'cached'][index]}`)
    .join(', ')

/** How many Questions the PM put to a person, and how many of those they rated theirs to decide. */
export const pmInterruptionsWords = ({ asked, rated, mine }: NonNullable<PmShow['interruptions']>) =>
  `${asked} asked, ${rated} rated, ${mine} of ${rated} yours`

/** The PM's spend as the panel words it. */
export const pmSpendLines = (spend: PmShow['spend']) => ({
  total: `${tokenWords(spend.tokens)}${
    spend.unreportedAttempts > 0
      ? `; incomplete: ${spend.unreportedAttempts === 1 ? '1 Step attempt' : `${spend.unreportedAttempts} Step attempts`} reported no tokens`
      : ''
  }`,
  released: String(spend.releasedTasks),
  perTask:
    spend.perTask === 'none yet'
      ? 'none yet'
      : `${tokenWords(spend.perTask)}${spend.perTask.incomplete ? ' (incomplete)' : ''}`
})

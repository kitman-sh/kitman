import { Atom } from '@effect/atom-vue'
import type { Memory, MemoryScope, TranscriptSearchResult } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Reactivity from 'effect/reactivity/Reactivity'
import * as RuntimeType from '@kitman/core/runtime-type'
import { knowledgeTabs, type NavigationQuery } from '~~/shared/types/route-contract'
import { kitmanRuntime, withApi } from './kitman-atoms'

export type KnowledgeTab = (typeof knowledgeTabs)[number]['value']

export const knowledgeTab = (query: NavigationQuery): KnowledgeTab => {
  const asked = query.tab

  return (RuntimeType.isString(asked) ? knowledgeTabs.find(tab => tab.value === asked)?.value : undefined) ?? 'memory'
}

const snippet = (text: string, width = 56) =>
  text.length <= width ? text : `${text.slice(0, width).replace(/\s+\S*$/u, '')}…`

type Names = {
  readonly person: (userId: string) => string | undefined
  readonly scope: (memory: Pick<Memory, 'scopeType' | 'scopeId'>) => string
}

const origin = (memory: Memory, names: Names) => {
  const verb = memory.status === 'proposed' ? 'Proposed by' : 'Added by'

  if (memory.createdByActorType === 'human') return `${verb} ${names.person(memory.createdByActorId) ?? 'someone'}`

  return `${verb} agent ${memory.createdByActorId}${memory.sourceType === 'run' ? ' in a Run' : ''}`
}

export const memoryScopeFilters: readonly { readonly label: string; readonly value: MemoryScope | 'all' }[] = [
  { label: 'All Memory', value: 'all' },
  { label: 'The Workspace', value: 'workspace' },
  { label: 'Repositories', value: 'repository' },
  { label: 'Loops', value: 'loop' },
  { label: 'Kits', value: 'kit' },
  { label: 'Teams', value: 'team' },
  { label: 'Tasks', value: 'task' }
]

/** Proposed Memory to review, newest first, then accepted Memory; of one scope when `scope` is given. */
export const memoryRows = (memories: readonly Memory[], names: Names, scope?: MemoryScope) =>
  memories
    .filter(memory => memory.status === 'proposed' || memory.status === 'accepted')
    .filter(memory => scope === undefined || memory.scopeType === scope)
    .toSorted(
      (left, right) =>
        Number(right.status === 'proposed') - Number(left.status === 'proposed') ||
        right.createdAt.localeCompare(left.createdAt)
    )
    .map(memory => {
      const named = snippet(memory.content)

      return {
        id: memory.id,
        content: memory.content,
        status: memory.status,
        at: memory.updatedAt,
        scope: names.scope(memory),
        owner:
          memory.scopeType === 'workspace' || memory.scopeType === 'team'
            ? { team: memory.scopeType === 'team' ? memory.scopeId : undefined }
            : undefined,
        from: origin(memory, names),
        run:
          memory.sourceType === 'run' && memory.sourceId !== undefined
            ? `/runs/${encodeURIComponent(memory.sourceId)}`
            : undefined,
        actions:
          memory.status === 'proposed'
            ? { accept: `Accept Memory: ${named}`, edit: `Edit Memory: ${named}`, reject: `Reject Memory: ${named}` }
            : undefined
      }
    })

/** `text` in runs, those that match `query` whatever their case marked. */
export const highlighted = (text: string, query: string) => {
  const escaped = query.trim().replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')

  if (escaped === '') return [{ text, match: false }]

  return text
    .split(new RegExp(`(${escaped})`, 'iu'))
    .flatMap((part, index) => (part === '' ? [] : [{ text: part, match: index % 2 === 1 }]))
}

const transcriptCount = (count: number) => (count === 1 ? '1 Transcript mentions' : `${count} Transcripts mention`)

export const transcriptResults = (result: TranscriptSearchResult, query: string) => ({
  announcement:
    result.total === 0
      ? `No Transcripts mention “${query}”.`
      : `${transcriptCount(result.total)} “${query}”.${result.items.length < result.total ? ` Showing the newest ${result.items.length}.` : ''}`,
  rows: result.items.map(hit => ({
    key: hit.stepAttemptId,
    title: `${hit.task?.key ?? hit.loop} · ${hit.step}${hit.attempt > 1 ? `, attempt ${hit.attempt}` : ''}`,
    task: hit.task?.title,
    facts: [...(hit.agent === undefined ? [] : [hit.agent]), hit.matches === 1 ? '1 match' : `${hit.matches} matches`],
    ranAt: hit.ranAt,
    excerpt: highlighted(hit.excerpt, query),
    to: `/runs/${encodeURIComponent(hit.runId)}?${new URLSearchParams({
      ...(hit.node === undefined ? undefined : { step: hit.node }),
      attempt: hit.stepAttemptId,
      at: String(hit.sequence)
    })}`
  }))
})

export const memoriesKey = (workspaceId: string) => `workspace:${workspaceId}:memories`

export const decisionsKey = (workspaceId: string) => `workspace:${workspaceId}:decisions`

/** Fails for a member who may not review Memory. */
export const proposedMemoryAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime
    .atom(withApi(api => api.listMemories(workspaceId, { status: 'proposed', limit: 100 })))
    .pipe(Atom.withReactivity([memoriesKey(workspaceId)]))
)

export const acceptedMemoryAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime
    .atom(withApi(api => api.listMemories(workspaceId, { limit: 100 })))
    .pipe(Atom.withReactivity([memoriesKey(workspaceId)]))
)

type OfMemory = { readonly workspaceId: string; readonly memoryId: string }

export const editMemoryAtom = kitmanRuntime.fn((input: OfMemory & { readonly content: string }) =>
  withApi(api => api.editMemory(input.memoryId, { content: input.content })).pipe(
    Reactivity.mutation([memoriesKey(input.workspaceId)])
  )
)

export const reviewMemoryAtom = kitmanRuntime.fn((input: OfMemory & { readonly accept: boolean }) =>
  withApi(api => (input.accept ? api.approveMemory(input.memoryId) : api.rejectMemory(input.memoryId))).pipe(
    Reactivity.mutation([memoriesKey(input.workspaceId)])
  )
)

/** The Workspace's Decisions and, once one is chosen, the Team's own. */
export const decisionsAtom = Atom.family((workspaceId: string) =>
  Atom.family((teamId: string) =>
    kitmanRuntime
      .atom(
        withApi(api =>
          Effect.all(
            [
              api.listDecisions('workspace', workspaceId, { limit: 100 }),
              ...(teamId === '' ? [] : [api.listDecisions('team', teamId, { limit: 100 })])
            ],
            { concurrency: 'unbounded' }
          )
        ).pipe(Effect.map(lists => ({ items: lists.flatMap(list => list.items) })))
      )
      .pipe(Atom.withReactivity([decisionsKey(workspaceId)]))
  )
)

/** The Workspace's Proposals of no Team and, once one is chosen, the Team's own, newest first. */
export const knowledgeProposalsAtom = Atom.family((workspaceId: string) =>
  Atom.family((teamId: string) =>
    kitmanRuntime.atom(
      withApi(api =>
        Effect.all(
          [
            api.listWorkspaceProposals(workspaceId, { limit: 50 }),
            ...(teamId === '' ? [] : [api.listProposals(teamId, { limit: 50 })])
          ],
          { concurrency: 'unbounded' }
        )
      ).pipe(
        Effect.map(lists => ({
          items: lists
            .flatMap(list => list.items)
            .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt))
        }))
      )
    )
  )
)

/** The Kits of a Team's Owner chain, or the Workspace's for no Team (''). */
export const ownerKitsAtom = Atom.family((workspaceId: string) =>
  Atom.family((teamId: string) =>
    kitmanRuntime.atom(withApi(api => api.listOwnerKits(workspaceId, teamId === '' ? {} : { teamId })))
  )
)

export const transcriptSearchAtom = Atom.family((workspaceId: string) =>
  Atom.family((query: string) =>
    kitmanRuntime.atom(
      query === ''
        ? Effect.succeed<TranscriptSearchResult>({ items: [], total: 0 })
        : withApi(api => api.searchTranscripts(workspaceId, { q: query }))
    )
  )
)

import { Atom } from '@effect/atom-vue'
import type { KitPreview, MarketplaceAdd, MarketplaceItem, MarketplaceItemKind } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { innerFamily } from './inner-family'
import { kitmanRuntime, type ReadView, taggedWith, withApi } from './kitman-atoms'

/** `check` is Add again: it checks npm for a newer version now. */
export type KitControl = {
  readonly action: 'check' | 'pin' | 'unpin' | 'remove'
  readonly label: string
  readonly name: string
}

export type MarketplaceAction =
  | {
      readonly state: 'add'
      readonly label: string
      readonly name: string
      readonly note: string
      /** The npm name whose preview is shown before Add is confirmed. */
      readonly preview?: string
    }
  | {
      readonly state: 'merge_request_open'
      readonly label: 'Merge request open'
      readonly link?: { readonly href: string; readonly label: string; readonly name: string }
    }
  | { readonly state: 'added'; readonly label: 'Added' }
  | {
      readonly state: 'installed'
      readonly label: string
      readonly problem?: string
      readonly note?: string
      readonly controls: readonly KitControl[]
    }

const mergeRequest = (number: string | undefined) =>
  number === undefined ? 'Merge request' : `Merge request !${number}`

const addNote = (item: MarketplaceItem) => {
  switch (item.reference?.type) {
    case 'npm':
      return 'Installs it from npm now and follows its latest version. Its Loops act for you.'
    case 'git':
      return 'Kitman opens a merge request that adds it to the Kit you deploy. It is added once a deploy holds it.'
    case undefined:
      return 'Takes effect now.'
  }
}

/** The one action an item offers when added to `target`, the Workspace or a Team by name. */
export const marketplaceAction = (item: MarketplaceItem, target: string): MarketplaceAction => {
  const status = item.status

  if (status.state === 'added') return { state: 'added', label: 'Added' }

  if (status.state === 'installed')
    return {
      state: 'installed',
      label: status.version === undefined ? 'installed' : `installed@${status.version}`,
      ...(status.problem === undefined ? undefined : { problem: status.problem }),
      ...(status.actsFor === undefined
        ? { note: 'It acts for nobody, so its Loops start only once someone Adds it again.' }
        : undefined),
      controls: [
        ...(status.pinnedVersion === undefined
          ? ([
              { action: 'check', label: 'Check for updates', name: `Check npm for a newer ${item.name} now` },
              ...(status.version === undefined
                ? []
                : ([
                    { action: 'pin', label: `Pin ${status.version}`, name: `Pin ${item.name} at ${status.version}` }
                  ] as const))
            ] as const)
          : ([{ action: 'unpin', label: 'Unpin', name: `Let ${item.name} follow npm's latest` }] as const)),
        { action: 'remove', label: 'Remove', name: `Remove ${item.name} from ${target}` }
      ]
    }

  if (status.state === 'merge_request_open')
    return {
      state: 'merge_request_open',
      label: 'Merge request open',
      ...(status.url === undefined
        ? undefined
        : {
            link: {
              href: status.url,
              label: mergeRequest(status.number),
              name: `${mergeRequest(status.number)} adding ${item.name}, opens ${status.forge}`
            }
          })
    }

  return {
    state: 'add',
    label: `Add to ${target}`,
    name: `Add ${item.name} to ${target}`,
    note: addNote(item),
    ...(item.reference?.type === 'npm' ? { preview: item.reference.name } : undefined)
  }
}

export const kitRemovalConsequence = (removal: string, loops?: number) => {
  if (loops === undefined) return `${removal}, with every Loop it supplies`

  if (loops === 0) return removal

  return `${removal}, with its ${loops === 1 ? '1 Loop' : `${loops} Loops`}`
}

export const kindLabel: Record<MarketplaceItemKind, string> = { kit: 'Kit' }

/**
 * What Add does next: an npm Kit first shows its preview, and is added only once that preview has loaded, so nothing is
 * installed without its disclosure.
 */
export const addStep = (
  action: MarketplaceAction,
  previewing: boolean,
  preview: ReadView<KitPreview | undefined>
): 'preview' | 'wait' | 'add' => {
  if (action.state !== 'add' || action.preview === undefined) return 'add'

  if (!previewing) return 'preview'

  return preview.state === 'ready' && preview.value !== undefined ? 'add' : 'wait'
}

/** What an npm Kit brings, as Add shows it before it is confirmed. */
export const kitPreviewSections = (preview: KitPreview | undefined) =>
  preview === undefined
    ? []
    : [
        {
          heading: 'Loops',
          lines: preview.loops.map(loop =>
            loop.when.length === 0
              ? loop.title
              : `${loop.title}, when ${loop.when.map(clause => clause.event).join(' or ')}`
          )
        },
        { heading: 'Agents', lines: preview.agents.map(agent => agent.id) },
        { heading: 'Skills', lines: preview.skills.map(skill => skill.name) },
        {
          heading: 'Plugins',
          lines: preview.plugins.map(plugin =>
            plugin.hooks.length === 0 ? plugin.name : `${plugin.name}, hooks ${plugin.hooks.join(', ')}`
          )
        },
        {
          heading: 'MCP servers',
          lines: preview.mcpServers.map(server =>
            server.host === undefined
              ? `${server.name} runs ${server.command ?? ''}`
              : `${server.name} at ${server.host}`
          )
        },
        { heading: 'Secrets', lines: [...preview.secrets] }
      ].filter(section => section.lines.length > 0)

/** What Settings lists: each item added to `target` or on its way there. */
export const marketplaceSettingsRows = (items: readonly MarketplaceItem[], target: string) =>
  items.flatMap(item =>
    item.status.state === 'add'
      ? []
      : [
          {
            id: item.id,
            item,
            name: item.name,
            kind: kindLabel[item.kind],
            source: item.source,
            action: marketplaceAction(item, target)
          }
        ]
  )

export type MarketplaceFilter = {
  readonly kind: 'all' | 'added'
  readonly category: string
  readonly q: string
}

export const visibleItems = (items: readonly MarketplaceItem[], filter: MarketplaceFilter) => {
  const q = filter.q.trim().toLowerCase()

  return items.filter(
    item =>
      (filter.kind === 'all' || item.status.state === 'added' || item.status.state === 'installed') &&
      (filter.category === '' || item.category === filter.category) &&
      [item.name, item.description, item.publisher, item.source].some(text => text.toLowerCase().includes(q))
  )
}

export const addedAnnouncement = (item: MarketplaceItem, target: string) => {
  switch (item.status.state) {
    case 'merge_request_open':
      return `Opened ${mergeRequest(item.status.number).toLowerCase()} on ${item.status.forge} to add ${item.name} to ${target}.`
    case 'installed':
      return `${item.name} ${item.status.version === undefined ? 'installed' : `installed@${item.status.version}`} on ${target}.`
    default:
      return `${item.name} added to ${target}.`
  }
}

const marketplaceKey = (workspaceId: string) => `workspace:${workspaceId}:marketplace`

/** The Marketplace as seen from a Team, or from the Workspace when `teamId` is empty. */
export const marketplaceAtom = Atom.family((workspaceId: string) =>
  innerFamily((teamId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.listMarketplace(workspaceId, teamId === '' ? {} : { teamId })))
      .pipe(taggedWith([marketplaceKey(workspaceId)]))
  )
)

export const addToMarketplaceAtom = kitmanRuntime.fn((input: MarketplaceAdd & { readonly workspaceId: string }) => {
  const { workspaceId, ...add } = input

  return withApi(api => api.addToMarketplace(workspaceId, add)).pipe(
    Reactivity.mutation([marketplaceKey(workspaceId), `workspace:${workspaceId}:kits`])
  )
})

/** What version `version` of npm Kit `name` brings, or its latest for an empty version; nothing for an empty name. */
export const kitPreviewAtom = Atom.family((workspaceId: string) =>
  innerFamily((name: string) =>
    innerFamily((version: string) =>
      kitmanRuntime.atom(
        name === ''
          ? Effect.undefined
          : withApi(api => api.previewKitInstall(workspaceId, version === '' ? { name } : { name, version }))
      )
    )
  )
)

/** The npm Kit an installed item is, at its installed version when known. */
export const installedKit = (item: MarketplaceItem) =>
  item.status.state === 'installed' && item.reference?.type === 'npm'
    ? { name: item.reference.name, version: item.status.version ?? '' }
    : undefined

/** Pins, unpins or removes an npm Kit installed on a Team, or on the Workspace when `teamId` is empty. */
export const kitControlAtom = kitmanRuntime.fn(
  (
    input: { readonly workspaceId: string; readonly teamId: string; readonly name: string } & (
      | { readonly action: 'pin'; readonly version: string }
      | { readonly action: 'unpin' | 'remove' }
    )
  ) => {
    const owner = input.teamId === '' ? {} : { teamId: input.teamId }

    return withApi(api => {
      switch (input.action) {
        case 'pin':
          return Effect.asVoid(api.pinKitInstall(input.workspaceId, input.name, { version: input.version }, owner))
        case 'unpin':
          return Effect.asVoid(api.unpinKitInstall(input.workspaceId, input.name, owner))
        case 'remove':
          return Effect.asVoid(api.removeKitInstall(input.workspaceId, input.name, owner))
      }
    }).pipe(Reactivity.mutation([marketplaceKey(input.workspaceId)]))
  }
)

import type { MarketplaceItem } from '@kitman/core'
import { addToMarketplaceAtom, kitControlAtom, type KitControl } from '~/utils/marketplace'

/**
 * Adds a Marketplace item, or runs a control on its installed npm Kit, for the Workspace or the Team `teamId` names
 * ('' for the Workspace). `onAdded` hears each add that lands, a check for updates among them.
 */
export const useKitControls = (
  workspaceId: () => string,
  teamId: () => string,
  onAdded: (added: MarketplaceItem) => void = () => {}
) => {
  const add = useAtomAction(addToMarketplaceAtom)
  const control = useAtomAction(kitControlAtom)
  const adding = ref<string>()
  /** The last add or control, when it failed. */
  const failed = ref<{ readonly itemId: string; readonly title: string; readonly message: string }>()

  const addItem = async (item: MarketplaceItem) => {
    adding.value = item.id
    failed.value = undefined

    if (
      await add.run({
        workspaceId: workspaceId(),
        kind: item.kind,
        id: item.id,
        ...(teamId() === '' ? undefined : { teamId: teamId() })
      })
    ) {
      const result = add.value.value

      if (result !== undefined) onAdded(result)
    } else failed.value = { itemId: item.id, title: 'Not added', message: add.failure.value }

    adding.value = undefined
  }

  const controlItem = async (item: MarketplaceItem, chosen: KitControl) => {
    if (item.reference?.type !== 'npm' || item.status.state !== 'installed') return

    const { version } = item.status

    if (chosen.action === 'check') return addItem(item)

    adding.value = item.id
    failed.value = undefined

    const install = { workspaceId: workspaceId(), teamId: teamId(), name: item.reference.name }

    const done =
      chosen.action !== 'pin'
        ? await control.run({ ...install, action: chosen.action })
        : version === undefined || (await control.run({ ...install, action: 'pin', version }))

    if (!done) failed.value = { itemId: item.id, title: 'Not changed', message: control.failure.value }

    adding.value = undefined
  }

  return { adding, failed, addItem, controlItem, addFailure: add.failure, controlFailure: control.failure }
}

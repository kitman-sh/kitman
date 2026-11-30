import type { Ref } from 'vue'
import { commandFor, focusAfter, type MenuRequest } from '~/utils/task-list-keys'
import { characterKeys } from './use-shortcuts'

/** True when a key press belongs to a field or an open dialog rather than the list, or is a character key turned off. */
export const keyIsTaken = (event: KeyboardEvent) =>
  event.defaultPrevented ||
  (event.key.length === 1 && !characterKeys.value) ||
  event.metaKey ||
  event.ctrlKey ||
  event.altKey ||
  (event.target instanceof HTMLElement &&
    (event.target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName))) ||
  document.querySelector('[role="dialog"]') !== null

/**
 * J and K move between `list`'s rows; S, P, A, L, T and R open the focused row's menus; M moves and X selects the
 * focused row, Shift+X selecting a range; Enter is the row link's own.
 */
export function useTaskListKeys(
  list: Readonly<Ref<HTMLElement | null>>,
  actions: {
    readonly create?: () => void
    readonly help?: () => void
    readonly move?: (taskId: string) => void
    readonly select?: (taskId: string, range: boolean) => void
  }
) {
  const menuRequest = ref<MenuRequest>()

  const onKey = (event: KeyboardEvent) => {
    if (keyIsTaken(event)) return

    const root = list.value

    const links = [...(root?.querySelectorAll<HTMLElement>('[data-row-link]') ?? [])].filter(
      link => link.closest('details:not([open])') === null
    )

    const active = document.activeElement?.closest<HTMLElement>('[data-task-row]')
    const row = active !== null && active !== undefined && root?.contains(active) ? active : undefined
    const command = commandFor(event.key.toLowerCase())

    switch (command) {
      case 'next':
      case 'previous': {
        const index = focusAfter(
          command,
          row === undefined ? undefined : links.findIndex(link => row.contains(link)),
          links.length
        )

        if (index === undefined) return

        links[index]?.focus()
        break
      }

      case 'state':
      case 'priority':
      case 'assignee':
      case 'labels':
      case 'type':
      case 'run':
        if (row?.dataset.taskRow === undefined) return

        menuRequest.value = { taskId: row.dataset.taskRow, menu: command }
        break
      case 'move':
        if (row?.dataset.taskRow === undefined || actions.move === undefined) return

        actions.move(row.dataset.taskRow)
        break
      case 'select':
        if (row?.dataset.taskRow === undefined || actions.select === undefined) return

        actions.select(row.dataset.taskRow, event.shiftKey)
        break
      case 'create':
        if (actions.create === undefined) return

        actions.create()
        break
      case 'help':
        if (actions.help === undefined) return

        actions.help()
        break
      default:
        return
    }

    event.preventDefault()
  }

  onMounted(() => window.addEventListener('keydown', onKey))
  onBeforeUnmount(() => window.removeEventListener('keydown', onKey))

  return { menuRequest }
}

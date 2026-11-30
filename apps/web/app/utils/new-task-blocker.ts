import type { ReadView } from '~/utils/kitman-atoms'

/** Why New task, which files into the first Team the person can see, cannot open yet. */
export const newTaskBlocker = (teams: ReadView<{ readonly items: readonly unknown[] }>) => {
  if (teams.state === 'loading') return 'Kitman is still reading your Teams'

  if (teams.state === 'failed') return `Your Teams could not be read: ${teams.message}`

  if (teams.value.items.length === 0) return 'There is no Team to file a Task in yet'

  return undefined
}

import type { Ref } from 'vue'
import type { PaletteTask, TaskAction } from '~/utils/command-palette'
import { characterKeysOn, rememberCharacterKeys } from '~/utils/shortcut-keys'

/** Off, no character-key shortcut fires (WCAG 2.1.4); ⌘K and Esc still do. */
export const characterKeys = ref(true)

/** The page shortcut sheets mounted now; with none, ? opens the shell's own. */
export const pageSheets = ref(0)

const browserStorage = {
  getItem: (key: string) => window.localStorage.getItem(key),
  setItem: (key: string, value: string) => window.localStorage.setItem(key, value)
}

/** Reads the signed-in person's switch into `characterKeys` whenever they change. */
export function useCharacterKeysPreference(personId: Readonly<Ref<string | undefined>>) {
  watch(
    personId,
    id => {
      if (import.meta.client) characterKeys.value = id === undefined || characterKeysOn(browserStorage, id)
    },
    { immediate: true }
  )
}

/** The switch the shortcut sheet holds, kept for the signed-in person. */
export function useCharacterKeysSwitch() {
  const personId = useSignedInPersonId(useSelectedWorkspaceId())

  return computed({
    get: () => characterKeys.value,
    set: on => {
      characterKeys.value = on

      if (personId.value !== undefined) rememberCharacterKeys(browserStorage, personId.value, on)
    }
  })
}

/** The New task or New run dialog the shell holds open; `loop` is the Loop New run opens on. */
export const useNewWork = () =>
  useState<{ readonly what: 'task' } | { readonly what: 'run'; readonly loop?: string } | undefined>(
    'kitman-new-work',
    () => undefined
  )

/** The Task on screen, whose actions the palette offers. */
export const usePaletteTask = () =>
  useState<(PaletteTask & { readonly teamKey: string }) | undefined>('kitman-palette-task', () => undefined)

/** A Task action the palette asked the Task's properties to open. */
export const useTaskCommand = () =>
  useState<{ readonly taskId: string; readonly action: Exclude<TaskAction, 'copy-link'> } | undefined>(
    'kitman-task-command',
    () => undefined
  )

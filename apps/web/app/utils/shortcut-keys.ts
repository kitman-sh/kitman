import { missionCopy, missionsPath } from '~~/shared/types/mission-copy'

/** How long G waits for the key that says where to go, in milliseconds. */
export const sequenceTimeout = 1200

export interface KeyPress {
  readonly key: string
  readonly at: number
  readonly target: { readonly tagName: string; readonly isContentEditable: boolean } | null
  readonly meta?: boolean
  readonly ctrl?: boolean
  readonly alt?: boolean
}

export interface ShortcutOptions {
  /** Off, G-sequences and ? never fire (WCAG 2.1.4); ⌘K still does. */
  readonly characterKeys: boolean
  /** Where G then T goes: the current Team's Tasks. */
  readonly teamTasks?: string
}

export type ShortcutState = { readonly gAt?: number }

export interface ShortcutRead {
  readonly state: ShortcutState
  readonly shortcut?: Shortcut
}

export type Shortcut =
  | { readonly kind: 'palette' }
  | { readonly kind: 'shortcuts' }
  | { readonly kind: 'go'; readonly to: string }

export const goShortcuts = [
  { key: 'i', label: 'Inbox', to: '/inbox' },
  { key: 'm', label: 'My work', to: '/work/my-tasks' },
  { key: 'r', label: 'Runs', to: '/runs' },
  { key: 'p', label: missionCopy.plural, to: missionsPath },
  { key: 'n', label: 'Visions', to: '/visions' },
  { key: 't', label: "the current Team's Tasks", to: undefined }
] as const

export const typingIn = (target: KeyPress['target']) =>
  target !== null && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))

/** What `press` asks for after `state`, and the state the next press reads. */
export function readShortcut(state: ShortcutState, press: KeyPress, options: ShortcutOptions): ShortcutRead {
  const key = press.key.toLowerCase()

  if ((press.meta || press.ctrl) && key === 'k') return { state: {}, shortcut: { kind: 'palette' } }

  if (!options.characterKeys || press.meta || press.ctrl || press.alt || typingIn(press.target)) return { state: {} }

  if (state.gAt !== undefined && press.at - state.gAt <= sequenceTimeout) {
    const to = key === 't' ? options.teamTasks : goShortcuts.find(shortcut => shortcut.key === key)?.to

    return to === undefined ? { state: {} } : { state: {}, shortcut: { kind: 'go', to } }
  }

  if (key === 'g') return { state: { gAt: press.at } }

  if (press.key === '?') return { state: {}, shortcut: { kind: 'shortcuts' } }

  return { state: {} }
}

type KeptValues = Pick<Storage, 'getItem' | 'setItem'>

const switchKey = (personId: string) => `kitman:character-keys:${personId}`

/** Whether `personId` keeps character-key shortcuts on; a refused or missing read is on. */
export function characterKeysOn(storage: KeptValues, personId: string) {
  try {
    return storage.getItem(switchKey(personId)) !== 'off'
  } catch {
    return true
  }
}

export function rememberCharacterKeys(storage: KeptValues, personId: string, on: boolean) {
  try {
    storage.setItem(switchKey(personId), on ? 'on' : 'off')
  } catch {
    // The switch then lasts only until the page reloads.
  }
}

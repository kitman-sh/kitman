/** A select menu's `ui` classes by slot. */
export type MenuUi = Readonly<Record<string, string | undefined>>

/** `ui` with its menu content at least as wide as the `min-w-*` class given. */
export const withMinWidth = (ui: MenuUi | undefined, minWidth: string) => ({
  ...ui,
  content: [ui?.content, minWidth].filter(Boolean).join(' ')
})

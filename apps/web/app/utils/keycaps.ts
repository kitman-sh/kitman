/** The UKbd value for `key`, named as KeyboardEvent.key or `meta` for Command or Control: a letter reads as its capital. */
export const kbdValue = (key: string) => (key.length === 1 ? key.toUpperCase() : key)

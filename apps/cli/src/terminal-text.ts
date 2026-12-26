import type * as Console from 'effect/Console'
import * as Predicate from 'effect/Predicate'

// A line's end, a tab and a colour pass. Every other control can move the cursor, rewrite the screen or set the
// clipboard.
// oxlint-disable-next-line no-control-regex -- a colour starts with one
const passing = /\r?\n|\t|\u001B\[[\d;]*m/y

const control = /\p{Cc}/gu

const spell = (found: string) => `\\u${(found.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}`

/** A value on one line, each control in it spelled out, so it cannot move the cursor or hide other lines. */
export const terminalText = (text: string) => text.replaceAll(control, spell)

/**
 * `text` as a terminal may be given it: every control that does more than end a line or colour it is spelled out, since
 * much of what the CLI prints was written by others. The spelling is JSON's own, so JSON keeps its meaning.
 */
export const printableText = (text: string) => {
  let end = 0

  return text.replace(control, (found, at: number) => {
    if (at < end) return found
    passing.lastIndex = at

    if (passing.test(text)) {
      end = passing.lastIndex

      return found
    }

    return spell(found)
  })
}

const printable = (values: readonly unknown[]) =>
  values.map(value => (Predicate.isString(value) ? printableText(value) : value))

/** `console`, with every text it prints made safe for the terminal. */
export const terminalConsole = (console: Console.Console): Console.Console => {
  const safely =
    (method: 'debug' | 'error' | 'group' | 'groupCollapsed' | 'info' | 'log' | 'trace' | 'warn') =>
    (...values: readonly unknown[]) =>
      console[method](...printable(values))

  return Object.assign(Object.create(console), {
    debug: safely('debug'),
    error: safely('error'),
    group: safely('group'),
    groupCollapsed: safely('groupCollapsed'),
    info: safely('info'),
    log: safely('log'),
    trace: safely('trace'),
    warn: safely('warn')
  })
}

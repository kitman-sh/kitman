import { storableText } from '@kitman/core/json'
import { journalEntryMaxBytes } from '@kitman/core/run-journal'

/** The most bytes of JSON a host Step's result may take, leaving room for the journal entry around it. */
export const resultMaxBytes = journalEntryMaxBytes - 4 * 1024

const encoder = new TextEncoder()

export const jsonBytes = <A extends object>(value: A) => encoder.encode(JSON.stringify(value)).byteLength

/** `text` at most `longest` long, marked where it was cut. */
export const cutText = (text: string, longest: number) =>
  text.length <= longest ? text : `${storableText(text.slice(0, longest - 1)).trimEnd()}…`

/**
 * The value itself when it fits one journal entry, else by the first of `cuts` that makes it fit, else by the last, so
 * the last has to make any value fit.
 */
export const fitByCutting = <A extends object>(value: A, cuts: readonly ((value: A) => A)[]) => {
  let fitted = value

  for (const cut of cuts) {
    if (jsonBytes(fitted) <= resultMaxBytes) return fitted
    fitted = cut(value)
  }

  return fitted
}

/** The first of `items` that take at most `budget` bytes together, and the bytes they take. */
export const leadingWithin = <A extends object>(items: readonly A[], budget: number) => {
  const kept: A[] = []
  let used = 0

  for (const item of items) {
    const size = jsonBytes(item) + 1

    if (used + size > budget) break
    kept.push(item)
    used += size
  }

  return { kept, used }
}

const digits = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

const midpoint = (after: string, before: string | undefined): string => {
  if (before !== undefined) {
    let shared = 0

    while ((after[shared] ?? '0') === before[shared]) shared++

    if (shared > 0) return before.slice(0, shared) + midpoint(after.slice(shared), before.slice(shared))
  }

  const low = after === '' ? 0 : digits.indexOf(after.charAt(0))
  const high = before === undefined ? digits.length : digits.indexOf(before.charAt(0))

  if (high - low > 1) return digits.charAt(Math.round((low + high) / 2))

  if (before !== undefined && before.length > 1) return before.slice(0, 1)

  return digits.charAt(low) + midpoint(after.slice(1), undefined)
}

/** A fractional sort key strictly between two keys; either end may be open. */
export const sortKeyBetween = (after: string | undefined, before: string | undefined) =>
  // Trailing zeros add no value; keeping them would produce a key with no room left before `before`.
  midpoint(after ?? '', before?.replace(/0+$/, ''))

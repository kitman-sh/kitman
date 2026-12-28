/**
 * How far a Mission's failed Plans came: `gained` records one, and says whether another Plan can turn out differently.
 * It can the first time a Plan fails for a cause, and after that only when a plan with fewer open concerns was kept
 * since. As those only become fewer, planning again on it always ends.
 */
export const planProgress = () => {
  let fewestConcerns = Number.POSITIVE_INFINITY
  const fewestAtCause = new Map<string, number>()

  return {
    gained: (cause: string, openConcerns: number | undefined) => {
      const before = fewestAtCause.get(cause)

      fewestConcerns = Math.min(fewestConcerns, openConcerns ?? fewestConcerns)
      fewestAtCause.set(cause, fewestConcerns)

      return before === undefined || fewestConcerns < before
    }
  }
}

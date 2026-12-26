import { Atom } from '@effect/atom-vue'

/** The family each value came from, held for as long as the value is. */
const origins = new WeakMap<object, object>()

/**
 * `Atom.family` for use inside another family.
 *
 * A family holds what it makes weakly, so a garbage collection takes an inner family while its atoms are still on the
 * page. The next lookup then makes other atoms, and a refresh or a change reaches nothing a person sees. Here each atom
 * holds the family it came from.
 */
export const innerFamily = <Arg, Made extends object>(make: (arg: Arg) => Made) => {
  const made = Atom.family(make)

  const family = (arg: Arg): Made => {
    const value = made(arg)

    origins.set(value, family)

    return value
  }

  return family
}

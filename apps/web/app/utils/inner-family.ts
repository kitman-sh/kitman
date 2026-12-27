import { Atom } from '@effect/atom-vue'

/** What holds its family: an atom, or a family further in. An object of atoms would not, as its atoms do not hold it. */
type Holder = Atom.Atom<unknown> | ((key: never) => object)

/** The family each value came from, held for as long as the value is. */
const origins = new WeakMap<Holder, object>()

/**
 * `Atom.family` for use inside another family.
 *
 * A family holds what it makes weakly, so a garbage collection takes an inner family while its atoms are still on the
 * page. The next lookup then makes other atoms, and a refresh or a change reaches nothing a person sees. Here each atom
 * holds the family it came from, so `make` must give a new one for each key.
 */
export const innerFamily = <Arg, Made extends Holder>(make: (arg: Arg) => Made) => {
  const made = Atom.family(make)

  const family = (arg: Arg): Made => {
    const value = made(arg)

    origins.set(value, family)

    return value
  }

  return family
}

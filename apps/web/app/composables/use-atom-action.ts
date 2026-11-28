import { Atom, useAtomSet } from '@effect/atom-vue'
import * as Exit from 'effect/Exit'
import { failureCode, failureMessage } from '~/utils/kitman-atoms'

/** Runs a write atom, keeping whether it is running, what it last gave and what its last failure said. */
export function useAtomAction<Arg, A, E>(atom: Atom.AtomResultFn<Arg, A, E> | (() => Atom.AtomResultFn<Arg, A, E>)) {
  const write = useAtomSet(Atom.isAtom(atom) ? () => atom : atom, { mode: 'promiseExit' })
  const pending = ref(false)
  const failure = ref('')
  const failureTag = ref<string>()
  const value = shallowRef<A>()

  const run = (input: Arg) => {
    pending.value = true
    failure.value = ''
    failureTag.value = undefined

    return write(input).then(exit => {
      pending.value = false

      if (Exit.isSuccess(exit)) {
        value.value = exit.value

        return true
      }

      failure.value = failureMessage(exit.cause)
      failureTag.value = failureCode(exit.cause)

      return false
    })
  }

  return { run, pending, failure, failureTag, value }
}

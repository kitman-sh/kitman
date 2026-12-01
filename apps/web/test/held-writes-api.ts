import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { flushPromises } from '@vue/test-utils'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'

/** An API that answers reads from `listed` and writes from `written`, by path suffix, holding every write until `answerWrites`. */
export const heldWritesApi = (
  listed: ReadonlyArray<readonly [string, RuntimeType.StructuredValue]>,
  written: ReadonlyArray<readonly [string, RuntimeType.StructuredValue]> = []
) => {
  const writes: string[] = []

  const waiting: (() => void)[] = []

  const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const method = init?.method ?? 'GET'

    const respond = (body: RuntimeType.StructuredValue) =>
      new Response(encodeJsonStringSync(RuntimeType.toJsonValue(body)))

    if (method === 'GET')
      return Promise.resolve(respond(listed.find(([suffix]) => url.pathname.endsWith(suffix))?.[1] ?? { items: [] }))

    writes.push(`${method} ${url.pathname}`)

    const answer = written.find(([suffix]) => url.pathname.endsWith(suffix))?.[1] ?? {}

    return new Promise<Response>(resolve => waiting.push(() => resolve(respond(answer))))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const answerWrites = async () => {
    waiting.splice(0).forEach(answer => answer())
    await flushPromises()
  }

  // SAFETY: an InjectionKey is the symbol Vue provides the value under.
  return { writes, answerWrites, global: { provide: { [registryKey as symbol]: registry } } }
}

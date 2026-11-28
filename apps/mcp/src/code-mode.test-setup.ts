import { afterAll } from 'vitest'
import * as Effect from 'effect/Effect'
import { disposeCodeModeGuests } from './code-mode-executor'

// A worker that ends with a warm guest is killed, and would leave its sidecar's temp directory behind.
afterAll(() => Effect.runPromise(disposeCodeModeGuests))

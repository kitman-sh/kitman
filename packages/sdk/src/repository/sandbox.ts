import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Ref from 'effect/Ref'
import {
  newQuickJSWASMModuleFromVariant,
  shouldInterruptAfterDeadline,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule
} from 'quickjs-emscripten-core'
import { reservedCommandNames } from './schema'

export const repositorySdkModule = '@kitman-sh/sdk/repository'

/** A module of a config, by the id its importers' specifiers resolve to. */
export interface GuestModule {
  readonly source: string
  readonly imports: ReadonlyMap<string, string>
}

/**
 * How long evaluating a config may take, which holds up everything else its process does. Evaluations given the same
 * `takenMs` add to it, and share the limit.
 */
export interface EvaluationTimeLimit {
  readonly limitMs: number
  readonly takenMs?: Ref.Ref<number>
}

export const EvaluationTime = Context.Reference<EvaluationTimeLimit>('@kitman-sh/sdk/repository/EvaluationTime', {
  defaultValue: () => ({ limitMs: 5_000 })
})

const memoryLimitBytes = 64 * 1024 * 1024

const maxStackSizeBytes = 1024 * 1024

const resultLimitCharacters = 1024 * 1024

/** Far more than a config's own promises need, and reached before a chain of jobs exhausts the memory limit. */
const jobLimit = 100_000

export const importRefused = (specifier: string) =>
  `it imports ${specifier}; a repository config may import only ${repositorySdkModule} and relative files`

const timedOut = (limitMs: number) =>
  `it did not finish within ${limitMs === 1000 ? 'a second' : `${limitMs / 1000} seconds`}`

/** What a guest reaches for to touch the host; QuickJS has none of them, and reaching for one fails the evaluation. */
const hostGlobals = [
  'process',
  'Bun',
  'Deno',
  'require',
  'module',
  'exports',
  '__dirname',
  '__filename',
  'global',
  'Buffer',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  'navigator',
  'location',
  'importScripts',
  'Worker'
]

const evaluationModule = 'kitman:evaluation'

const entryModule = 'kitman:entry'

const guardSource = `(function (refuse) {
  var names = ${JSON.stringify(hostGlobals)};
  for (var index = 0; index < names.length; index++) (function (name) {
    Object.defineProperty(globalThis, name, {
      configurable: false,
      get: function () { refuse(name); throw new ReferenceError(name + ' is not available to a repository config'); }
    });
  })(names[index]);
})`

const describeSource = `(function (error) {
  try {
    if (error !== null && typeof error === 'object' && typeof error.name === 'string' && typeof error.message === 'string')
      return error.name + ': ' + error.message;
    return typeof error === 'string' ? error : 'a thrown ' + typeof error;
  } catch (_) {
    return 'an unreadable error';
  }
})`

/**
 * Marks what `defineRepository` returned and encodes the default export as a JSON tree that keeps what JSON drops: an
 * own key whose value is undefined, and `__proto__` as a key. It takes the built-ins it uses before the config runs.
 */
const evaluationSource = `
const apply = Reflect.apply;
const weakAdd = WeakSet.prototype.add;
const weakHas = WeakSet.prototype.has;
const isArray = Array.isArray;
const getPrototypeOf = Object.getPrototypeOf;
const ownKeys = Reflect.ownKeys;
const stringify = JSON.stringify;
const isFiniteNumber = Number.isFinite;
const ObjectPrototype = Object.prototype;
const ArrayPrototype = Array.prototype;
const declarations = new WeakSet();
const stop = {};
let refusal = '';

export const declare = config => {
  if (config !== null && typeof config === 'object') apply(weakAdd, declarations, [config]);
  return config;
};

const isIdentifier = key => {
  if (key.length === 0) return false;
  for (let index = 0; index < key.length; index++) {
    const c = key[index];
    const letter = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '$';
    if (!letter && !(index > 0 && c >= '0' && c <= '9')) return false;
  }
  return true;
};

const segment = (at, key) =>
  typeof key === 'number' ? at + '[' + key + ']' : isIdentifier(key) ? (at === '' ? key : at + '.' + key) : at + '[' + stringify(key) + ']';

const refuse = (at, what) => {
  refusal = (at === '' ? 'the default export' : at) + ' ' + what;
  throw stop;
};

const isIndex = (key, length) => {
  const number = +key;
  return '' + number === key && number >= 0 && number < length && number % 1 === 0;
};

const encode = (value, at, depth) => {
  if (value === undefined) return ['u'];
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return isFiniteNumber(value) ? value : refuse(at, 'is not a finite number');
  if (typeof value !== 'object') return refuse(at, 'is a ' + typeof value + ', not a plain value');
  if (depth === 32) return refuse(at, 'is nested more than 32 levels deep');
  const keys = ownKeys(value);
  for (let index = 0; index < keys.length; index++)
    if (typeof keys[index] === 'symbol') refuse(at, 'has a symbol key, which a Repository Profile cannot hold');
  if (isArray(value)) {
    if (getPrototypeOf(value) !== ArrayPrototype) refuse(at, 'is an array of a class, not a plain value');
    const length = value.length;
    for (let index = 0; index < keys.length; index++)
      if (keys[index] !== 'length' && !isIndex(keys[index], length)) refuse(segment(at, keys[index]), 'is a named key of an array, not a plain value');
    const items = [];
    for (let index = 0; index < length; index++) items[index] = encode(value[index], segment(at, index), depth + 1);
    return ['a', items];
  }
  const prototype = getPrototypeOf(value);
  if (prototype !== ObjectPrototype && prototype !== null) refuse(at, 'is an object of a class, not a plain value');
  const entries = [];
  for (let index = 0; index < keys.length; index++)
    entries[index] = [keys[index], encode(value[keys[index]], segment(at, keys[index]), depth + 1)];
  return ['o', entries];
};

export const evaluate = module => {
  try {
    if (!('default' in module)) return stringify({ refused: 'it has no default export' });
    const config = module.default;
    if (config !== null && typeof config === 'object' && !apply(weakHas, declarations, [config]))
      return stringify({ refused: 'its default export is not what defineRepository from @kitman-sh/sdk/repository returns' });
    return stringify({ value: encode(config, '', 0) });
  } catch (error) {
    if (error === stop) return stringify({ refused: refusal });
    throw error;
  }
};
`

const sdkSource = `import { declare } from '${evaluationModule}';
export const defineRepository = config => declare(config);
export const reservedCommandNames = Object.freeze(${JSON.stringify(reservedCommandNames)});
`

/** The runtime exports the config gets from `@kitman-sh/sdk/repository`, which are the public module's. */
export const sdkModuleExports = ['defineRepository', 'reservedCommandNames']

export type GuestOutcome = { readonly evaluated: string } | { readonly refused: string }

const variant = Effect.runSync(
  Effect.cached(
    Effect.promise(() => import('@jitl/quickjs-singlefile-mjs-release-sync').then(loaded => loaded.default))
  )
)

const runModules = (
  runtime: QuickJSRuntime,
  context: QuickJSContext,
  entry: string,
  limitMs: number,
  expired: () => boolean,
  refusals: readonly string[]
): GuestOutcome => {
  const reason = (fallback: string) => ({ refused: expired() ? timedOut(limitMs) : (refusals[0] ?? fallback) })
  const describer = context.unwrapResult(context.evalCode(describeSource))

  const describe = (error: QuickJSHandle) => {
    if (expired()) return 'an unreadable error'

    const described = context.callFunction(describer, context.undefined, error)

    if (described.error !== undefined) {
      described.error.dispose()

      return 'an unreadable error'
    }

    const text =
      context.typeof(described.value) === 'string' ? context.getString(described.value) : 'an unreadable error'

    described.value.dispose()

    return text.slice(0, 500)
  }

  try {
    const entrySource = `import { evaluate } from '${evaluationModule}';
import * as config from ${JSON.stringify(entry)};
export const result = evaluate(config);
`

    const evaluated = context.evalCode(entrySource, entryModule, { type: 'module' })

    if (evaluated.error !== undefined) {
      const thrown = describe(evaluated.error)

      evaluated.error.dispose()

      return reason(`it throws ${thrown}`)
    }

    const promise = evaluated.value

    try {
      for (let executed = 0; !expired() && runtime.hasPendingJob();) {
        if (executed > jobLimit) return { refused: `it queues more than ${jobLimit} promise jobs` }

        const jobs = runtime.executePendingJobs(256)

        if (jobs.error !== undefined) {
          const thrown = describe(jobs.error)

          jobs.error.dispose()

          return reason(`it throws ${thrown}`)
        }

        executed += jobs.value
      }

      if (expired()) return { refused: timedOut(limitMs) }

      const state = context.getPromiseState(promise)

      if (state.type === 'pending') return reason('it awaits a promise that never settles')

      if (state.type === 'rejected') {
        const thrown = describe(state.error)

        state.error.dispose()

        return reason(`it throws ${thrown}`)
      }

      try {
        if (refusals[0] !== undefined) return { refused: refusals[0] }

        const result = context.getProp(state.value, 'result')

        try {
          if (context.typeof(result) !== 'string') return { refused: 'it does not evaluate to a readable value' }

          const text = context.getString(result)

          return text.length > resultLimitCharacters
            ? { refused: `its Repository Profile is longer than ${resultLimitCharacters} characters` }
            : { evaluated: text }
        } finally {
          result.dispose()
        }
      } finally {
        if (state.value !== promise) state.value.dispose()
      }
    } finally {
      promise.dispose()
    }
  } finally {
    describer.dispose()
  }
}

const runGuest = (
  quickJs: QuickJSWASMModule,
  modules: ReadonlyMap<string, GuestModule>,
  entry: string,
  deadlineAt: number,
  limitMs: number
): GuestOutcome => {
  const deadline = shouldInterruptAfterDeadline(deadlineAt)

  let interrupted = false
  const expired = () => interrupted
  const refusals: string[] = []

  const refuse = (reason: string) => {
    if (refusals.length < 16) refusals.push(reason)
  }

  const runtime = quickJs.newRuntime({
    memoryLimitBytes,
    maxStackSizeBytes,
    interruptHandler: guest => (interrupted ||= deadline(guest) === true)
  })

  const sources = new Map([
    [evaluationModule, evaluationSource],
    [repositorySdkModule, sdkSource],
    ...[...modules].map(([id, module]) => [id, module.source] as const)
  ])

  const importsOf = (base: string): ReadonlyMap<string, string> | undefined =>
    base === entryModule
      ? new Map([
          [evaluationModule, evaluationModule],
          [entry, entry]
        ])
      : base === repositorySdkModule
        ? new Map([[evaluationModule, evaluationModule]])
        : modules.get(base)?.imports

  runtime.setModuleLoader(
    name => sources.get(name) ?? { error: new Error(`${name} is not a module of this config`) },
    (base, requested) => {
      const id = importsOf(base)?.get(requested)

      if (id !== undefined) return id

      refuse(importRefused(requested))

      return { error: new Error(importRefused(requested)) }
    }
  )

  const context = runtime.newContext()

  try {
    const guard = context.unwrapResult(context.evalCode(guardSource))

    const reach = context.newFunction('refuse', name => {
      refuse(`it reaches for ${context.getString(name)}, which a repository config runs without`)
    })

    context.unwrapResult(context.callFunction(guard, context.undefined, reach)).dispose()

    reach.dispose()
    guard.dispose()

    return runModules(runtime, context, entry, limitMs, expired, refusals)
  } catch (error) {
    // The time can end before the config starts, and what prepares for it then throws.
    if (expired()) return { refused: timedOut(limitMs) }

    throw error
  }
}

/**
 * Evaluates `entry` of `modules` in QuickJS, compiled to WebAssembly: a runtime of its own with only the language's
 * built-ins, so no network, environment or file, under a deadline and a memory limit. Only strings cross back.
 * Each evaluation gets its own WebAssembly instance, dropped whole afterwards, since freeing a runtime that was
 * interrupted mid-job aborts QuickJS.
 */
export const runInSandbox = (modules: ReadonlyMap<string, GuestModule>, entry: string) =>
  Effect.gen(function* () {
    const loaded = yield* variant

    const module = yield* Effect.tryPromise({
      try: () => newQuickJSWASMModuleFromVariant(loaded),
      catch: () => 'QuickJS does not start'
    })

    const { limitMs, takenMs } = yield* EvaluationTime
    const leftMs = limitMs - (takenMs === undefined ? 0 : yield* Ref.get(takenMs))

    if (leftMs <= 0) return { refused: timedOut(limitMs) } satisfies GuestOutcome
    const startedAt = yield* Clock.currentTimeMillis

    const evaluation = Effect.try({
      try: () => runGuest(module, modules, entry, startedAt + leftMs, limitMs),
      catch: error => `it does not run: ${error instanceof Error ? error.message : 'an unreadable error'}`
    })

    return yield* takenMs === undefined
      ? evaluation
      : Effect.ensuring(
          evaluation,
          Effect.flatMap(Clock.currentTimeMillis, endedAt => Ref.update(takenMs, taken => taken + endedAt - startedAt))
        )
  })

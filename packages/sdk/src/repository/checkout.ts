import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import type * as PlatformError from 'effect/PlatformError'

/** Whether a path relative to the checkout's root stays inside it, compared by whole path segments. */
export const staysInside = (path: Path.Path, relative: string) =>
  relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)

const isNotFound = (error: PlatformError.PlatformError) => Predicate.isTagged(error.reason, 'NotFound')

/**
 * The real path of the file at `file` in the checkout whose real root is `checkout`, or none when no file is there. It
 * fails, saying why, when the path leads outside the checkout or cannot be read, so nothing outside is ever opened.
 */
export const locateInCheckout = (checkout: string, file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const shown = path.relative(checkout, file)

    if (!staysInside(path, shown)) return yield* Effect.fail(`${file} is outside the checkout`)

    const real = yield* fs.realPath(file).pipe(
      Effect.asSome,
      Effect.catchIf(isNotFound, () => Effect.succeedNone),
      Effect.mapError(error => `${shown} cannot be read: ${error.message}`)
    )

    if (Option.isNone(real)) return Option.none<string>()

    const relative = path.relative(checkout, real.value)

    if (relative === '' || !staysInside(path, relative))
      return yield* Effect.fail(`${shown} leads outside the checkout`)

    const info = yield* fs.stat(real.value).pipe(Effect.mapError(error => `${shown} cannot be read: ${error.message}`))

    if (info.type === 'Directory') return Option.none<string>()

    if (info.type !== 'File') return yield* Effect.fail(`${shown} is not a file`)

    return real
  })

export const readInCheckout = (checkout: string, real: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return yield* fs
      .readFileString(real)
      .pipe(Effect.mapError(error => `${path.relative(checkout, real)} cannot be read: ${error.message}`))
  })

export const moduleExtensions = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json'] as const

const typeScriptFor = new Map([
  ['.js', '.ts'],
  ['.mjs', '.mts'],
  ['.cjs', '.cts']
])

export const isRelativeSpecifier = (specifier: string) => specifier.startsWith('./') || specifier.startsWith('../')

/**
 * The real path of the file a relative `specifier` in `importer` names, resolved as Bun resolves it: as written, with
 * a module extension, a `.js` name for its `.ts` file, or a directory's `index` file.
 */
export const resolveInCheckout = (checkout: string, importer: string, specifier: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const base = path.resolve(path.dirname(importer), specifier)
    const extension = path.extname(base)
    const typeScript = typeScriptFor.get(extension)

    const candidates = [
      base,
      ...moduleExtensions.map(added => base + added),
      ...(typeScript === undefined ? [] : [base.slice(0, -extension.length) + typeScript]),
      ...moduleExtensions.map(added => path.join(base, `index${added}`))
    ]

    for (const candidate of candidates) {
      const found = yield* locateInCheckout(checkout, candidate)

      if (Option.isSome(found)) return found.value
    }

    return yield* Effect.fail(`${path.relative(checkout, importer)} imports ${specifier}, which does not exist`)
  })

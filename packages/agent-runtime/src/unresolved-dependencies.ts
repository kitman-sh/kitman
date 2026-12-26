// Also runs alone inside a check's Environment, with `jsonc.ts` beside it, so it imports nothing else outside Node.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { existsSync, readFileSync, realpathSync } from 'node:fs'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import path from 'node:path'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { jsonFromJsonc } from './jsonc'

const isObject = (value: JsonValue | undefined): value is JsonObject => value instanceof Object && !Array.isArray(value)

const parsedObject = (json: string): JsonObject | undefined => {
  try {
    const parsed: JsonValue = JSON.parse(json)

    return isObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

const declaredNames = (manifest: JsonValue | undefined, fields: readonly string[]) => {
  if (!isObject(manifest)) return []
  const optional = isObject(manifest.optionalDependencies) ? Object.keys(manifest.optionalDependencies) : []

  return fields.flatMap(field => {
    const declared = manifest[field]

    return isObject(declared) ? Object.keys(declared).filter(name => !optional.includes(name)) : []
  })
}

const textOf = (file: string) => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

/**
 * What does not resolve, from each workspace `bun.lock` names through every installed package's own dependencies, as
 * `<workspace dir or package> cannot resolve <name>`. Each package resolves from its real path, as Node does, so a link
 * missing inside Bun's isolated store (`node_modules/.bun`) is found too. Undefined when `bun.lock` cannot be read; it
 * yields now and then, for its caller's other work.
 */
export function* unresolvedDependencies(worktree: string): Generator<void, readonly string[] | undefined> {
  const lockfile = path.join(worktree, 'bun.lock')

  if (!existsSync(lockfile)) return []
  const parsed = parsedObject(jsonFromJsonc(textOf(lockfile)))

  if (parsed === undefined) return undefined

  const workspaces = isObject(parsed.workspaces) ? parsed.workspaces : {}
  const store = path.join(worktree, 'node_modules', '.bun')
  const within = (root: string, dir: string) => !path.relative(root, dir).startsWith('..')

  // A clean install links a stored package's dependencies beside it, so Bun's hoisted fallback above doesn't count.
  const linkedWithin = (dir: string) =>
    within(store, dir) ? path.join(store, path.relative(store, dir).split(path.sep)[0] ?? '') : worktree

  const located = (start: string, name: string, root: string): string | undefined => {
    let dir = start

    for (;;) {
      const candidate = path.join(dir, 'node_modules', name)

      try {
        if (existsSync(path.join(candidate, 'package.json'))) return realpathSync(candidate)
      } catch {
        // Ignore unreadable entries and continue walking upward.
      }

      const parent = path.dirname(dir)

      if (dir === root || parent === dir || !within(root, parent)) return undefined
      dir = parent
    }
  }

  const unresolved: string[] = []
  const visited = new Set<string>()

  let due = Object.entries(workspaces).map(([dir, workspace]) => ({
    from: path.join(worktree, dir),
    label: dir === '' ? '.' : dir,
    names: declaredNames(workspace, ['dependencies', 'devDependencies'])
  }))

  while (due.length > 0) {
    const next: typeof due = []

    for (const { from, label, names } of due) {
      const root = linkedWithin(from)

      for (const name of names) {
        const found = located(from, name, root)

        if (found === undefined) {
          unresolved.push(`${label} cannot resolve ${name}`)
          continue
        }

        if (visited.has(found)) continue

        visited.add(found)
        next.push({
          from: found,
          label: name,
          names: declaredNames(parsedObject(textOf(path.join(found, 'package.json'))), ['dependencies'])
        })

        if (visited.size % 256 === 0) yield
      }
    }

    due = next
  }

  return unresolved.toSorted()
}

/** What is wrong when `unresolvedDependencies` gives nothing. */
export const unreadableLockfile = 'bun.lock is not valid JSONC'

if (import.meta.main) {
  const finding = unresolvedDependencies(Bun.argv[2] ?? '.')
  let found = finding.next()

  while (found.done !== true) found = finding.next()

  process.stdout.write(found.value?.join('; ') ?? unreadableLockfile)
  process.exitCode = found.value === undefined ? 1 : 0
}

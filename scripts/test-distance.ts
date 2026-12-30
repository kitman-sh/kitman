// How far each Vitest test file is from a change, by the imports between them, and which of them a time budget holds.
import { DEFAULT_FILE_WEIGHT, toRelativePosixPath, weightOf } from './vitest-shard-sequencer'

/** Files that change how every test runs, which no test imports. */
const everyTestReads = ['bun.lock', 'package.json', 'tsconfig.base.json', 'vitest.config.ts']

export const affectsEveryTest = (changed: readonly string[]) => changed.some(file => everyTestReads.includes(file))

export const isTest = (file: string) => /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file)

export const isCode = (file: string) => /\.(?:[cm]?tsx?|vue)$/u.test(file)

/** The workspace directory of `file`, such as `packages/core`; `scripts` and the like are one of their own. */
export const packageOf = (file: string) =>
  /^(?:apps|packages|kits)\/[^/]+/u.exec(file)?.[0] ?? (file.includes('/') ? file.slice(0, file.indexOf('/')) : '')

/**
 * How far a package's tests are from a file of it that nothing imports, such as its manifest or a migration: behind the
 * tests that import a changed file.
 */
const setupDistance = 2

/** A file no import leads to, though its package may read it. */
const isSetup = (file: string) => (!isCode(file) && !file.endsWith('.md')) || file.endsWith('.config.ts')

/** The names Nuxt gives a file without an import: a component's own, and what a composable or helper exports. */
const autoImported = /^(?:apps\/(?:web|site)\/app\/(components|composables|utils)|packages\/brand\/(components))\//u

const usesAutoImports = (file: string) => /^(?:apps\/(?:web|site)|packages\/brand)\//u.test(file)

/** A Nuxt or Vite alias as a path from the root. */
const unaliased = (from: string, path: string) => {
  const home = packageOf(from)

  if (path.startsWith('~~/')) return `/${home}/${path.slice(3)}`

  if (path.startsWith('~/')) return `/${home}/app/${path.slice(2)}`

  if (path.startsWith('#shared')) return `/${home}/shared${path.slice('#shared'.length)}`

  return undefined
}

const transpilers = {
  ts: new Bun.Transpiler({ loader: 'ts' }),
  tsx: new Bun.Transpiler({ loader: 'tsx' })
}

const scanned = (file: string, text: string) => {
  const script = file.endsWith('.vue')
    ? Array.from(text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gu), ([, code]) => code).join('\n')
    : text

  try {
    return transpilers[file.endsWith('x') ? 'tsx' : 'ts'].scan(script)
  } catch {
    return { imports: [], exports: [] }
  }
}

/** The files `text` reads or starts by a path from its own directory. */
const pathsIn = (text: string) => [
  ...Array.from(text.matchAll(/'(\.{1,2}\/[^'\n]+\.\w+)'/gu), ([, path = '']) => path),
  ...Array.from(text.matchAll(/(?:dirname|import\.meta\.dir)\}\/([\w./-]+\.\w+)/gu), ([, path]) => `./${path}`)
]

/** What each code file of `texts` imports, reads or starts, among `files`, the repository's own at `root`. */
export const importsIn = (root: string, files: readonly string[], texts: ReadonlyMap<string, string>) => {
  const known = new Set(files)
  const resolved = new Map<string, string | undefined>()

  const resolve = (from: string, path: string) => {
    const home = path.startsWith('.') ? from.slice(0, Math.max(0, from.lastIndexOf('/'))) : packageOf(from)
    const alias = unaliased(from, path)
    const key = `${home} ${path}`

    if (!resolved.has(key)) {
      let found: string | undefined

      try {
        found = toRelativePosixPath(root, Bun.resolveSync(alias === undefined ? path : root + alias, `${root}/${home}`))
      } catch {
        found = undefined
      }

      resolved.set(key, found)
    }

    const file = resolved.get(key)

    return file !== undefined && known.has(file) && file !== from ? [file] : []
  }

  const imports = new Map<string, Set<string>>()
  const byName = new Map<string, string[]>()

  for (const [file, text] of texts) {
    const { imports: found, exports: names } = scanned(file, text)
    const paths = [...found.map(({ path }) => path), ...pathsIn(text)]
    imports.set(file, new Set(paths.flatMap(path => resolve(file, path))))

    const auto = autoImported.exec(file)

    if (auto === null || isTest(file)) continue

    const component = file.slice(file.lastIndexOf('/') + 1).split('.')[0] ?? ''

    for (const name of auto.includes('components') ? [component] : names)
      byName.set(name, [...(byName.get(name) ?? []), file])
  }

  for (const [file, text] of texts) {
    if (!usesAutoImports(file)) continue

    for (const [word] of text.matchAll(/[A-Za-z]\w+/gu))
      // Nuxt puts the directories before a component's own name, as in `TasksTaskPage`.
      for (const start of [0, ...Array.from(word.matchAll(/(?<=[a-z0-9])[A-Z]/gu), ({ index }) => index)])
        for (const named of byName.get(word.slice(start)) ?? []) if (named !== file) imports.get(file)?.add(named)
  }

  return imports
}

/** What a test uses to find files from where it is itself. */
const findsFiles = /import\.meta\.(?:dir|dirname|url|filename|path|glob)\b|process\.cwd\(\)/u

const readsFiles = /\breadFile|\bBun\.file\(|\bexists(?:Sync)?\(/u

/** The recorded seconds up to which a test is run on a guess of what it reads. */
const shortSeconds = 8

const listsFiles = /\breaddir|readDirectory|\bGlob\b|import\.meta\.glob|ls-files/u

/** `path` from the directory `from`, both from the root; undefined outside the repository. */
const joined = (from: string, path: string) => {
  const parts = from === '' ? [] : from.split('/')

  for (const part of path.split('/'))
    if (part === '..') {
      if (parts.pop() === undefined) return undefined
    } else if (part !== '' && part !== '.') parts.push(part)

  return parts.join('/')
}

/**
 * The paths each of `tests` reads or lists beside its imports, by the files and directories of `files` its text names;
 * the empty path is the whole repository. Where the text does not tell, it is a guess, made for short tests only: one that
 * lists files or names none may read any of its package, and anything when it goes up to the root.
 */
export const readsIn = (
  files: readonly string[],
  texts: ReadonlyMap<string, string>,
  tests: readonly string[]
): ReadonlyMap<string, readonly string[]> => {
  const known = new Set(files.flatMap(file => Array.from(file.matchAll(/\/|$/gu), ({ index }) => file.slice(0, index))))
  const reads = new Map<string, readonly string[]>()

  for (const test of tests) {
    const text = texts.get(test) ?? ''
    const lists = listsFiles.test(text)

    if (!findsFiles.test(text) || !(lists || readsFiles.test(text))) continue

    const own = test.slice(0, test.lastIndexOf('/'))
    const home = packageOf(test)
    const named = new Set<string>()
    // As in `join(import.meta.dirname, '..', '..')`.
    let toRoot = (text.match(/'\.\.'/gu) ?? []).length >= own.split('/').length

    for (const [, quoted, template] of text.matchAll(/'([^'\n]*)'|`([^`]*)`/gu))
      for (const path of (quoted ?? template ?? '').split(/\$\{[^}]*\}/u)) {
        if (!/^[\w.@/-]*\/[\w.@/-]*$/u.test(path)) continue

        const goesUp = /^[./]+$/u.test(path)
        const from = path.startsWith('.') ? [own] : ['', home, own]
        const found = from.map(directory => joined(directory, path)).find(at => at === '' || known.has(at ?? ''))

        if (found === '' && path.startsWith('.')) toRoot = true
        else if (found !== undefined && found !== '' && !goesUp) named.add(found)
      }

    const isGuess = (lists || named.size === 0) && weightOf(test) <= shortSeconds

    if (isGuess || named.size > 0) reads.set(test, [...(isGuess ? [toRoot ? '' : home] : []), ...named])
  }

  return reads
}

/** Whether `file` is `path` or under it. */
const isAt = (path: string, file: string) => path === '' || file === path || file.startsWith(`${path}/`)

/**
 * How many imports each file of `files` is from the nearest of `changed`: 0 for a changed one, 1 for one that imports
 * it or, by `reads`, reads it. Files nothing leads to are left out.
 */
export const distances = (
  files: readonly string[],
  imports: ReadonlyMap<string, ReadonlySet<string>>,
  changed: readonly string[],
  reads: ReadonlyMap<string, readonly string[]> = new Map()
) => {
  const importers = new Map<string, string[]>()

  const add = (file: string, imported: string) => {
    const known = importers.get(imported)

    if (known === undefined) importers.set(imported, [file])
    else known.push(file)
  }

  for (const [file, imported] of imports) for (const to of imported) add(file, to)

  const setupOf = new Set(changed.flatMap(file => (isSetup(file) ? [packageOf(file)] : [])))
  const byDistance: string[][] = [[...changed]]
  byDistance[1] = [...reads].flatMap(([test, paths]) =>
    paths.some(path => changed.some(file => isAt(path, file))) ? [test] : []
  )
  byDistance[setupDistance] = files.filter(file => setupOf.has(packageOf(file)))

  const found = new Map<string, number>()

  for (let distance = 0; distance < byDistance.length; distance += 1)
    for (const file of byDistance[distance] ?? []) {
      if (found.has(file)) continue
      found.set(file, distance)
      const next = (byDistance[distance + 1] ??= [])
      next.push(...(importers.get(file) ?? []))
    }

  return found
}

/**
 * The seconds in which a run's tests must end by `costOf` and `endsIn`. With about 12 before the first test starts, such
 * a run ends within 100, and the time limit of 110 stops none.
 */
export const runSeconds = 80

/**
 * Seconds that test files took on a busy Runner, where that is far more than their recorded time gives: most start real
 * processes. Each is the most seen in the test checks of 29 and 30 December 2026, for files that took 30 or more.
 */
export const runnerSeconds = new Map([
  ['packages/agent-runtime/src/verification-executor.checks.test.ts', 129],
  ['packages/agent-runtime/src/agent-step-executor.core.test.ts', 92],
  ['apps/cli/src/runner-start.environments.test.ts', 91],
  ['packages/agent-runtime/src/verification-executor.postgres.test.ts', 90],
  ['packages/agent-runtime/src/herdr-core-agent-backend.test.ts', 86],
  ['apps/cli/src/runner-removal.test.ts', 86],
  ['packages/agent-runtime/src/command-repositories.test.ts', 71],
  ['apps/cli/src/runner-start.deploys-and-pressure.test.ts', 66],
  ['packages/agent-runtime/src/verification-executor.runs.test.ts', 66],
  ['packages/agent-runtime/src/agent-step-executor.profile.test.ts', 46],
  ['packages/agent-runtime/src/check-environment.lifecycle.test.ts', 46],
  ['packages/application/src/host-effect.contract.test.ts', 45],
  ['apps/api/src/live/runner-rpc.real-postgres.test.ts', 44],
  ['packages/application/src/claim-order.contract.test.ts', 41],
  ['packages/agent-runtime/src/agent-step-executor.opencode.test.ts', 38],
  ['apps/cli/src/pair.test.ts', 35],
  ['apps/cli/src/runner-update-busy.test.ts', 34],
  ['packages/agent-runtime/src/verification-executor.shared-runner.test.ts', 34],
  ['packages/application/src/verification.store.contract.test.ts', 32]
])

/** What Vitest takes on a busy Runner to start a test file, with its transform and imports. */
const startSeconds = 3

/** How long the tests of a file take on a busy Runner, for each second recorded on GitHub's full processors. */
const runnerFactor = 0.9

/**
 * The seconds a test file takes one worker on a busy Runner. Checked with `endsIn` on 19 runs there of 29 December 2026,
 * of 6 to 117 files on 2 and 5 workers, most of which it was fitted to: it puts each of the 15 that were stopped at 104 s
 * or more, and of the 4 that ended none took longer than it says.
 */
export const costOf = (file: string, weights?: Readonly<Record<string, number>>) =>
  startSeconds +
  ((weights === undefined ? runnerSeconds.get(file) : undefined) ??
    runnerFactor * Math.max(0, weightOf(file, weights) - DEFAULT_FILE_WEIGHT))

/** When the last of `costs` ends on `workers` that each take the next one as they get free. */
export const endsIn = (costs: readonly number[], workers: number) => {
  const ends = Array.from({ length: workers }, () => 0)

  for (const cost of costs) {
    const next = ends.indexOf(Math.min(...ends))
    ends[next] = (ends[next] ?? 0) + cost
  }

  return Math.max(...ends)
}

export type Choice = {
  /** The test files to run, in the order to start them: the changed ones, then the others, the longest first in each. */
  readonly run: readonly string[]
  /** The changed test files that do not fit, the shortest first. */
  readonly changedLeft: readonly string[]
  /** The other files the change may affect, nearest first. */
  readonly left: readonly string[]
}

/**
 * Chooses among `tests` those the change affects that `workers` end within `seconds`: the changed ones, the shortest
 * first so that most of them run; then the nearest others. Before them all come the short ones of `readers` that read a
 * changed file, as each takes little and an agent is told of them by no import. One that alone takes longer than that
 * never runs, as it would be stopped each time. The same change to the same files always gives the same choice.
 */
export const chooseTests = (options: {
  readonly tests: readonly string[]
  readonly distanceOf: ReadonlyMap<string, number>
  readonly changed: readonly string[]
  readonly workers: number
  /** The tests that read files by path, as `readsIn` finds them. */
  readonly readers?: ReadonlyMap<string, unknown>
  readonly seconds?: number
  readonly weights?: Readonly<Record<string, number>>
}): Choice => {
  const { tests, distanceOf, changed, workers, readers, seconds = runSeconds, weights } = options
  const changedPackages = new Set(changed.map(packageOf))
  const isChanged = new Set(changed)
  const any = affectsEveryTest(changed)
  const ofPackage = new Map<string, number>()
  const cost = (file: string) => costOf(file, weights)

  const nearest = tests
    .toSorted()
    .flatMap(file => {
      const home = packageOf(file)
      const earlier = ofPackage.get(home) ?? 0
      ofPackage.set(home, earlier + 1)
      const distance = distanceOf.get(file)
      const elsewhere = changedPackages.has(home) ? 0 : 1

      if (distance !== undefined) return [{ file, rank: [distance, elsewhere, 0] }]

      // No import says which of these is nearest, so each package gives one in turn.
      return any ? [{ file, rank: [Number.MAX_SAFE_INTEGER, earlier, elsewhere] }] : []
    })
    .toSorted((one, other) => one.rank.map((rank, at) => rank - (other.rank[at] ?? 0)).find(by => by !== 0) ?? 0)
    .map(({ file }) => file)

  const own: string[] = []
  const others: string[] = []
  const changedLeft: string[] = []
  const left: string[] = []
  const longestFirst = (files: readonly string[]) => files.toSorted((one, other) => cost(other) - cost(one))
  const inOrder = () => [...longestFirst(own), ...longestFirst(others)]

  /** Adds `file` to `to` when all still end in time. */
  const fits = (file: string, to: string[]) => {
    to.push(file)

    if (endsIn(inOrder().map(cost), workers) <= seconds) return true
    to.pop()

    return false
  }

  const first = nearest.filter(
    file => !isChanged.has(file) && readers?.has(file) && distanceOf.get(file) === 1 && cost(file) <= startSeconds
  )

  for (const file of first) if (!fits(file, others)) left.push(file)

  const changedTests = nearest.filter(file => isChanged.has(file)).toSorted((one, other) => cost(one) - cost(other))

  for (const file of changedTests) if (!fits(file, own)) changedLeft.push(file)

  const taken = new Set([...isChanged, ...first])

  for (const file of nearest) if (!taken.has(file) && !fits(file, others)) left.push(file)

  return { run: inOrder(), changedLeft, left }
}

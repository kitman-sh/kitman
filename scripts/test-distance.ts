// How far each Vitest test file is from a change, by the imports between them, and which of them a time budget holds.
import { toRelativePosixPath, weightOf } from './vitest-shard-sequencer'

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

/**
 * How many imports each file of `files` is from the nearest of `changed`: 0 for a changed one, 1 for one that imports
 * it. Files nothing leads to are left out.
 */
export const distances = (
  files: readonly string[],
  imports: ReadonlyMap<string, ReadonlySet<string>>,
  changed: readonly string[]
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
  byDistance[1] = []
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
 * The recorded seconds of tests one worker is given. A Runner took 1.25 times as long as recorded in ordinary runs, 1.7
 * times under load, and over 2.1 times for one file in ten: 85 s then, of the 110 a run may take with its start.
 */
export const secondsPerWorker = 40

export type Choice = {
  /** The test files to run, nearest first: the changed ones, then as many others as the budget holds. */
  readonly run: readonly string[]
  /** The other files the change may affect, nearest first. */
  readonly left: readonly string[]
  /** The recorded seconds of the changed test files, which run even when they are more than the budget. */
  readonly changedSeconds: number
  /** The recorded seconds the budget holds. */
  readonly budget: number
}

/**
 * Chooses among `tests` those the change affects, nearest first, within what `workers` run in time. The same change to
 * the same files always gives the same choice.
 */
export const chooseTests = (options: {
  readonly tests: readonly string[]
  readonly distanceOf: ReadonlyMap<string, number>
  readonly changed: readonly string[]
  readonly workers: number
  /** The recorded seconds other tests take of the same workers. */
  readonly taken?: number
  readonly weights?: Readonly<Record<string, number>>
}): Choice => {
  const { tests, distanceOf, changed, workers, taken = 0, weights } = options
  const budget = Math.max(0, secondsPerWorker * workers - taken)
  const changedPackages = new Set(changed.map(packageOf))
  const any = affectsEveryTest(changed)
  const ofPackage = new Map<string, number>()

  const ranked = tests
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

  const run: string[] = []
  const left: string[] = []
  let seconds = 0
  let changedSeconds = 0

  for (const { file, rank } of ranked) {
    const weight = weightOf(file, weights)

    if (rank[0] === 0) changedSeconds += weight
    else if (weight > secondsPerWorker || seconds + weight > budget) {
      left.push(file)
      continue
    }

    run.push(file)
    seconds += weight
  }

  return { run, left, changedSeconds, budget }
}

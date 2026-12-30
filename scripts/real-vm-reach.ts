// What the real-VM tests reach through imports and the paths they name, from the files as they are, so that no list of
// it has to be kept. It resolves names itself: CI asks before it installs any package.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- it runs before any package is installed
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'

const root = import.meta.dir.slice(0, -'/scripts'.length)

/** `path` without its `.` and `..`. */
const normalized = (path: string) => {
  const parts: string[] = []

  for (const part of path.split('/'))
    if (part === '..') parts.pop()
    else if (part !== '.' && part !== '') parts.push(part)

  return parts.join('/')
}

const directoryOf = (file: string) => file.slice(0, file.lastIndexOf('/'))

const isFile = (path: string) => statSync(`${root}/${path}`, { throwIfNoEntry: false })?.isFile() === true

/** The file of this repository that `file` means by `specifier`; undefined for a package from elsewhere. */
export const resolved = (file: string, specifier: string) => {
  const inPackage = /^@kitman\/([\w-]+)(?:\/(.+))?$/u.exec(specifier)

  const path = specifier.startsWith('.')
    ? normalized(`${directoryOf(file)}/${specifier}`)
    : inPackage === null
      ? undefined
      : `packages/${inPackage[1]}/src/${inPackage[2] ?? 'index'}`

  return path === undefined ? undefined : [path, `${path}.ts`, `${path}/index.ts`].find(isFile)
}

/** What `text`, of `file`, names in its `../fixtures`: a file, or all of a directory. */
const fixturesNamedIn = (file: string, text: string) => {
  const fixtures = normalized(`${directoryOf(file)}/../fixtures`)

  if (!text.includes("'../fixtures'") || !existsSync(`${root}/${fixtures}`)) return []
  const names = [...text.matchAll(/'(\w[\w./-]*)'/gu)].map(([, name]) => name)

  return readdirSync(`${root}/${fixtures}`, { recursive: true, encoding: 'utf8' })
    .filter(fixture => names.some(name => fixture === name || fixture.startsWith(`${name}/`)))
    .map(fixture => `${fixtures}/${fixture}`)
    .filter(isFile)
}

const transpiler = new Bun.Transpiler({ loader: 'ts' })

/** The specifiers `text` imports, or names by a path from its own directory. */
export const specifiersIn = (text: string) => [
  ...transpiler.scanImports(text).map(({ path }) => path),
  ...Array.from(text.matchAll(/import\.meta\.dirname\}\/([\w./-]+\.\w+)/gu), ([, path]) => `./${path}`),
  ...Array.from(text.matchAll(/'([\w-]+\.ts)'/gu), ([, path]) => `./${path}`)
]

const namedBy = (file: string) => {
  const text = readFileSync(`${root}/${file}`, 'utf8')
  const fromRoot = Array.from(text.matchAll(/root\}\/([\w./-]+\.\w+)/gu), ([, path = '']) => path).filter(isFile)

  return [
    ...specifiersIn(text).flatMap(specifier => resolved(file, specifier) ?? []),
    ...fromRoot,
    ...fixturesNamedIn(file, text)
  ]
}

/** What the real-VM tests reach that almost every change does, or that decides nothing about a VM. */
const notCovered = [
  /^(?:packages\/(?:application|core|live|oversight|sdk)|apps\/mcp)\//u,
  /^packages\/agent-runtime\/src\/(?:env|repository-conventions)\.ts$/u,
  /^apps\/cli\/src\/(?:auth|commands|errors|herdr-runner-credential|index|init|mcp-auth|running-kitman-version|test-support)\.ts$/u
]

export const isCovered = (file: string) => !notCovered.some(pattern => pattern.test(file))

/** They bring together every part of the Runner, so what only they name is not followed. */
const gathering =
  /^packages\/agent-runtime\/src\/(?:agent-step-executor|harness-adapters|herdr-core-agent-backend|herdr-executor|runner-host-cause|verification-executor)\.ts$/u

/**
 * `tests`, and every file they reach that `counts`, through the files that `follows` says to read. As CI asks it, those
 * are the files the real-VM tests cover.
 */
export const reachedFrom = (
  tests: readonly string[],
  follows = (file: string) => !gathering.test(file),
  counts = isCovered
) => {
  const reached = new Set(tests)

  // A Set gives what is added to it while it is read.
  for (const file of reached)
    if (file.endsWith('.ts') && follows(file)) for (const named of namedBy(file)) if (counts(named)) reached.add(named)

  return reached
}

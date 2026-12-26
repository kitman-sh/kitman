import * as Effect from 'effect/Effect'

/** The file a repository describes its checks, commands, Secrets and network to Kitman in (ADR-0112). */
export const repositoryConfigFile = 'kitman.config.ts'

/** The files a change lists, under both names when renamed. */
export type GateListing = {
  readonly paths: readonly string[]
  /** The forge may have left some out. */
  readonly more?: boolean | undefined
}

/** What the gate reads of a ChangeRequest's repository. */
export type GateReader = {
  /** The files `head` changes since it forked off `base`; undefined where the forge cannot compare them. */
  readonly changedFiles: (input: {
    readonly base: string
    readonly head: string
  }) => Effect.Effect<GateListing | undefined, Error>
  /** Every file of the repository at `ref`; undefined where the forge cannot list them. */
  readonly filesAt: (input: { readonly ref: string }) => Effect.Effect<GateListing | undefined, Error>
  /** A text file at `ref`; undefined when there is none. */
  readonly textAt: (input: { readonly path: string; readonly ref: string }) => Effect.Effect<string | undefined, Error>
}

/** How many files the repository's configs are read through, as many as its evaluator loads. */
const readLimit = 256

const directoryOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), 0))

const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/** A relative specifier from `directory`, from the repository root; undefined when it leaves the repository. */
const resolvedFrom = (directory: string, specifier: string) => {
  const segments = directory === '' ? [] : directory.split('/')

  for (const segment of specifier.split('/')) {
    if (segment === '' || segment === '.') continue

    if (segment !== '..') segments.push(segment)
    else if (segments.pop() === undefined) return undefined
  }

  return segments.join('/')
}

const moduleExtensions = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json']

const typeScriptFor = new Map([
  ['.js', '.ts'],
  ['.mjs', '.mts'],
  ['.cjs', '.cts']
])

/** The files a relative import or `extends` entry may name: a module as Bun resolves it, or a directory's config. */
const referenceCandidates = (base: string) => {
  const extension = /\.[^./]+$/u.exec(base)?.[0]
  const typeScript = extension === undefined ? undefined : typeScriptFor.get(extension)
  const inside = (file: string) => (base === '' ? file : `${base}/${file}`)

  return [
    ...(base === '' ? [] : [base, ...moduleExtensions.map(added => base + added)]),
    ...(extension === undefined || typeScript === undefined ? [] : [base.slice(0, -extension.length) + typeScript]),
    ...moduleExtensions.map(added => inside(`index${added}`)),
    inside(repositoryConfigFile)
  ]
}

// Every relative string counts, whatever names it (an import, an `extends` entry, a constant), so none is missed.
const relativeLiteral = /(['"`])(\.{1,2}(?:\/[^'"`\n]*)?)\1/gu

/** The files each relative string in a config's or module's text may name, from the repository root. */
const referencedFiles = (path: string, text: string) =>
  [...text.matchAll(relativeLiteral)].flatMap(match => {
    const resolved = resolvedFrom(directoryOf(path), match[2] ?? '')

    return resolved === undefined ? [] : referenceCandidates(resolved)
  })

/**
 * A Kit's `kitman.config.ts` declares a Kit, which Kitman never reads as a repository's config: it imports `defineKit`
 * from the SDK and exports what it returns. Anything else may be a repository's.
 */
const declaresKit = (text: string) =>
  /\bimport\s*\{[^}]*\bdefineKit\b[^}]*\}\s*from\s*['"]@kitman-sh\/sdk(?:\/loop)?['"]/u.test(text) &&
  /\bexport\s+default\s+defineKit\s*\(/u.test(text) &&
  !/\bdefineRepository\b/u.test(text)

const isRepositoryConfig = (text: string | undefined) => text !== undefined && !declaresKit(text)

/** The configs among `changed` that are a repository's at the head or at the target: a Kit's is not. */
const changedConfigs = (reader: GateReader, changed: readonly string[], refs: readonly string[]) =>
  Effect.filter(
    changed.filter(path => nameOf(path) === repositoryConfigFile),
    path =>
      Effect.map(
        Effect.forEach(refs, ref => reader.textAt({ path, ref })),
        texts => texts.some(isRepositoryConfig)
      )
  )

/**
 * Every repository config on `ref`, whichever RepoBinding it applies to, and every file it extends or imports, from the
 * repository root, or why Kitman cannot read them all. A file an earlier candidate would shadow counts
 * too: adding it changes what the config uses.
 */
const filesConfigsUse = (reader: GateReader, ref: string) =>
  Effect.gen(function* () {
    const tree = yield* reader.filesAt({ ref })

    if (tree === undefined) return { unread: "the forge cannot list the repository's files" }

    if (tree.more === true) return { unread: "the forge lists only some of the repository's files" }

    const present = new Set(tree.paths)
    const used = new Set<string>()
    const read = new Set<string>()

    const readAll = (paths: readonly string[]) => {
      const next = [...new Set(paths)].filter(path => present.has(path) && !read.has(path))

      for (const path of next) read.add(path)

      return Effect.forEach(next, path => Effect.map(reader.textAt({ path, ref }), text => ({ path, text })), {
        concurrency: 8
      })
    }

    const configs = yield* readAll(tree.paths.filter(path => nameOf(path) === repositoryConfigFile))
    let modules = configs.filter(config => isRepositoryConfig(config.text))

    for (const { path } of modules) used.add(path)

    while (modules.length > 0) {
      const referenced = modules.flatMap(({ path, text }) => (text === undefined ? [] : referencedFiles(path, text)))

      for (const path of referenced) used.add(path)

      if (read.size > readLimit + configs.length)
        return { unread: `the repository's configs use more than ${readLimit} files` }

      modules = yield* readAll(referenced)
    }

    return { used }
  })

/** Why only a person approves a change Kitman cannot read enough of. */
export const unknownGate = (why: string) =>
  `Kitman cannot tell whether the change touches the repository's ${repositoryConfigFile} or a file it uses: ${why}, so only a person approves it`

/**
 * Why only a person may approve the change at `head`: it changes a repository's `kitman.config.ts`, a bumped pin among
 * them, or a file any repository config on the target branch extends or imports, which can give checks Secrets, widen
 * the network and let commands use further repositories. Undefined when it changes none of them. A change Kitman cannot
 * read enough of is a person's too.
 */
export const gateChangeAt = (
  reader: GateReader,
  at: { readonly head: string; readonly targetBranch: string }
): Effect.Effect<string | undefined, Error> =>
  Effect.gen(function* () {
    const head = at.head.toLowerCase()
    const listing = yield* reader.changedFiles({ base: at.targetBranch, head })

    if (listing === undefined) return unknownGate('the forge cannot list the files it changes')

    if (listing.more === true) return unknownGate('it changes more files than the forge lists')

    if (listing.paths.length === 0) return undefined

    const configs = yield* changedConfigs(reader, listing.paths, [head, at.targetBranch])
    const uses = configs.length > 0 ? { used: new Set<string>() } : yield* filesConfigsUse(reader, at.targetBranch)

    if ('unread' in uses) return unknownGate(uses.unread)

    const changed = [...new Set([...configs, ...listing.paths.filter(path => uses.used.has(path))])]

    if (changed.length === 0) return undefined

    return `It changes ${changed.join(', ')}, the repository's gate in ${repositoryConfigFile}, which can give checks Secrets, widen the network and let commands use further repositories: only a person approves it, even in full auto`
  })

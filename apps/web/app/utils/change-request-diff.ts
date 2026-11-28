import type { ChangeRequestChangedFile, ChangeRequestFiles } from '@kitman/core'

/** Changed lines above which a file's diff starts collapsed, so a big change opens fast. */
export const largeDiffLines = 400

const generatedNames = new Set([
  'bun.lock',
  'bun.lockb',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'Cargo.lock',
  'Gemfile.lock',
  'composer.lock',
  'poetry.lock',
  'uv.lock',
  'go.sum',
  'flake.lock'
])

const generatedPaths = [
  /(?:^|[./_-])generated\.[^/]+$/u,
  /\.min\.(?:js|css)$/u,
  /\.map$/u,
  /\.snap$/u,
  /(?:^|\/)__snapshots__\//u,
  /(?:^|\/)(?:dist|vendor|node_modules)\//u,
  /(?:^|\/)drizzle\/.*snapshot\.json$/u,
  /(?:^|\/)meta\/_journal\.json$/u
]

const generatedMarker = /@generated|do not edit/iu

const isGenerated = (file: ChangeRequestChangedFile) =>
  generatedNames.has(file.path.split('/').at(-1) ?? '') ||
  generatedPaths.some(pattern => pattern.test(file.path)) ||
  (file.patch
    ?.split('\n')
    .filter(line => line.startsWith('+'))
    .slice(0, 5)
    .some(line => generatedMarker.test(line)) ??
    false)

const changedLines = (file: ChangeRequestChangedFile) =>
  file.additions !== undefined || file.deletions !== undefined
    ? (file.additions ?? 0) + (file.deletions ?? 0)
    : (file.patch?.split('\n').filter(line => line.startsWith('+') || line.startsWith('-')).length ?? 0)

/** FNV-1a, enough to tell two patches or paths apart in a key. */
export const digest = (text: string) => {
  let hash = 0x811c9dc5

  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }

  return (hash >>> 0).toString(36)
}

const namedEscapes = new Map([
  ['"', '\\"'],
  ['\\', '\\\\'],
  ['\x07', '\\a'],
  ['\b', '\\b'],
  ['\t', '\\t'],
  ['\n', '\\n'],
  ['\v', '\\v'],
  ['\f', '\\f'],
  ['\r', '\\r']
])

const needsQuoting = (char: string) =>
  char === '"' || char === '\\' || char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f

const escaped = (char: string) =>
  needsQuoting(char) ? (namedEscapes.get(char) ?? `\\${char.charCodeAt(0).toString(8).padStart(3, '0')}`) : char

/** A path in a git header, C-quoted as git quotes it when it holds a quote, backslash, control character or edge space. */
const headerPath = (prefix: string, path: string) =>
  path.split('').some(needsQuoting) || path.trim() !== path
    ? `"${prefix}${path.split('').map(escaped).join('')}"`
    : `${prefix}${path}`

const hunkHeader = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/u

/** Rewrites each hunk's line counts to the lines it holds, dropping a cut-off last line and any emptied hunk. */
const fitHunks = (patch: string) => {
  const lines = patch.split('\n')

  if (!patch.endsWith('\n')) lines.pop()

  const hunks: { header: RegExpMatchArray; body: string[] }[] = []
  const preamble: string[] = []

  for (const line of lines) {
    const header = line.match(hunkHeader)

    if (header !== null) hunks.push({ header, body: [] })
    else if (hunks.length === 0) preamble.push(line)
    else hunks.at(-1)?.body.push(line)
  }

  const fitted = hunks.flatMap(({ header: [, oldStart, newStart, context], body }) => {
    const old = body.filter(line => line.startsWith(' ') || line.startsWith('-')).length
    const added = body.filter(line => line.startsWith(' ') || line.startsWith('+')).length

    return old + added === 0 ? [] : [`@@ -${oldStart},${old} +${newStart},${added} @@${context ?? ''}`, ...body]
  })

  return [...preamble, ...fitted].join('\n')
}

const gitPatch = (file: ChangeRequestChangedFile, patch: string) => {
  const before = file.previousPath ?? file.path
  const added = file.status === 'added'
  const removed = file.status === 'removed'
  const body = file.patchState === 'truncated' ? fitHunks(patch) : patch

  return [
    `diff --git ${headerPath('a/', before)} ${headerPath('b/', file.path)}`,
    ...(added ? ['new file mode 100644'] : []),
    ...(removed ? ['deleted file mode 100644'] : []),
    ...(file.previousPath === undefined
      ? []
      : [`rename from ${headerPath('', before)}`, `rename to ${headerPath('', file.path)}`]),
    added ? '--- /dev/null' : `--- ${headerPath('a/', before)}`,
    removed ? '+++ /dev/null' : `+++ ${headerPath('b/', file.path)}`,
    body.endsWith('\n') ? body : `${body}\n`
  ].join('\n')
}

const notes = {
  shown: undefined,
  omitted: 'The forge sent no patch for this file.',
  truncated: 'The patch is cut short here; the rest is on the forge.',
  binary: 'A binary file, with no patch.'
} as const satisfies Record<ChangeRequestChangedFile['patchState'], string | undefined>

export type DiffFile = ChangeRequestChangedFile & {
  /** The element id the file list jumps to. */
  readonly anchor: string
  /** Stays the same while the file's patch does, so a reviewed mark outlives pushes that leave it alone. */
  readonly reviewKey: string
  /** The patch with git headers, for @pierre/diffs; absent when there is none to show. */
  readonly patch?: string
  readonly note?: string
  /** Why the file starts collapsed. */
  readonly flag?: 'Generated' | 'Large diff' | 'Cut short'
  readonly collapsedByDefault: boolean
}

const diffFile = (file: ChangeRequestChangedFile): DiffFile => {
  const flag = isGenerated(file)
    ? 'Generated'
    : changedLines(file) > largeDiffLines
      ? 'Large diff'
      : file.patchState === 'truncated'
        ? 'Cut short'
        : undefined

  const { patch, ...rest } = file
  const note = notes[file.patchState]

  return {
    ...rest,
    anchor: `diff-${digest(file.path)}-${file.path.length}`,
    reviewKey: `${file.path}@${digest(patch ?? file.patchState)}`,
    ...(patch === undefined || patch.length === 0 ? undefined : { patch: gitPatch(file, patch) }),
    ...(note === undefined ? undefined : { note }),
    ...(flag === undefined ? undefined : { flag }),
    collapsedByDefault: flag !== undefined || patch === undefined
  }
}

/** A ChangeRequest's changed files as the diff view shows them, with the head commit they were read at. */
export const diffView = (listed: Pick<ChangeRequestFiles, 'files' | 'headSha'>) => ({
  files: (listed.files ?? []).map(diffFile),
  ...(listed.headSha === undefined ? undefined : { head: { sha: listed.headSha, short: listed.headSha.slice(0, 7) } })
})

export type DiffView = ReturnType<typeof diffView>

/** Whether a file's diff is collapsed: a reviewed file folds away unless opened again. */
export const isCollapsed = (file: DiffFile, state: { readonly reviewed: boolean; readonly opened?: boolean }) =>
  state.opened === undefined ? state.reviewed || file.collapsedByDefault : !state.opened

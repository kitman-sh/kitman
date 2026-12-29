// Has `tsc --noEmit` fail at once in this repository, and name the command that checks types in a fraction of its
// memory. `bun install` runs it: `typescript` is installed anew, and the `tsc` people and agents run is its bin file.
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { runScript } from './script'

/** The real compiler, from an installed `typescript`, for a script that means it. */
export const realTsc = 'node_modules/typescript/lib/tsc.js'

const guard = `#!/usr/bin/env node
// Written by scripts/guard-tsc.ts of this repository, in place of TypeScript's own.
const args = process.argv.slice(2)
const isFlag = (arg, ...names) => names.includes(arg.toLowerCase().replace(/^--?/, '')) && arg.startsWith('-')
const noEmit = args.findIndex(arg => isFlag(arg, 'noemit'))

if (noEmit !== -1 && args[noEmit + 1]?.toLowerCase() !== 'false') {
  const project = args[args.findIndex(arg => isFlag(arg, 'p', 'project')) + 1]
  const named = args.some(arg => isFlag(arg, 'p', 'project')) && project !== undefined ? project : '<workspace>'

  console.error(
    [
      '\`tsc --noEmit\` is off in this repository: it takes several times the memory of the type check CI runs. Run instead:',
      '  bun check --no-script -p ' + named,
      '  bun run typecheck    # every workspace, .vue files included'
    ].join('\\n')
  )
  process.exitCode = 1
} else import('../lib/tsc.js')
`

/** Guards the `tsc` of every `typescript` installed at `root`, and returns their paths. */
export const guardTsc = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const workspaces = [...new Bun.Glob('{apps,kits,packages}/*/package.json').scanSync(root)].map(path.dirname)
  const bins = new Set<string>()

  for (const workspace of ['.', ...workspaces]) {
    const installed = path.join(root, workspace, 'node_modules/typescript')

    if (yield* fs.exists(installed)) bins.add(path.join(yield* fs.realPath(installed), 'bin/tsc'))
  }

  for (const bin of bins) {
    // A new file in its place: the installed one may be the very file of Bun's cache, which other checkouts share.
    yield* fs.writeFileString(`${bin}.partial`, guard, { mode: 0o755 })
    yield* fs.rename(`${bin}.partial`, bin)
  }

  return [...bins]
})

if (import.meta.main)
  runScript(
    Effect.gen(function* () {
      const bins = yield* guardTsc(`${import.meta.dirname}/..`)

      if (bins.length === 0) yield* Console.error('No installed `typescript` to guard: `tsc --noEmit` still runs.')
    })
  )

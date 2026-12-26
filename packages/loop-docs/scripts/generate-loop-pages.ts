import * as Effect from 'effect/Effect'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { loopPages, loopPagesDirectory } from '../src/loop-pages'
import { repositoryRoot } from '../src/shipped-steps'

const directory = path.join(repositoryRoot, loopPagesDirectory)

const pages = await Effect.runPromise(loopPages)

// A Loop that is gone takes its page along.
rmSync(directory, { recursive: true, force: true })

mkdirSync(directory, { recursive: true })

for (const [file, page] of pages) writeFileSync(path.join(directory, file), page)

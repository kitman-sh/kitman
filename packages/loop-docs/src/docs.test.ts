import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { defaultHostsGuide, withDefaultHosts } from './default-hosts'
import { regions, typescriptBlocks } from './regions'
import { loopPages, loopPagesDirectory } from './loop-pages'
import { generated, repositoryRoot, shippedSteps } from './shipped-steps'
import { forkSteps, stepsPage } from './steps-page'

// Reading the Kit's outlines takes a while on a busy machine.
setDefaultTimeout(60_000)

const read = (file: string) => readFileSync(path.join(repositoryRoot, file), 'utf8')

const packageRoot = path.resolve(import.meta.dirname, '..')

const examples = readdirSync(path.join(packageRoot, 'examples'), { recursive: true, encoding: 'utf8' })
  .filter(file => file.endsWith('.ts'))
  .flatMap(file => regions(readFileSync(path.join(packageRoot, 'examples', file), 'utf8')))

/** The pages whose TypeScript examples must be regions of the typechecked examples. */
const pages = [
  'docs/loops/authoring.md',
  'packages/sdk/README.md',
  ...readdirSync(path.join(repositoryRoot, 'apps/web/content/docs'), { recursive: true, encoding: 'utf8' })
    .filter(file => file.endsWith('.md'))
    .map(file => `apps/web/content/docs/${file}`)
]

describe('the guides', () => {
  test('show only TypeScript that is a region of an example module', () => {
    const unmatched = pages.flatMap(page =>
      typescriptBlocks(read(page))
        .filter(block => !examples.includes(block.code))
        .map(block => `${page}:${block.line}`)
    )

    expect(unmatched).toEqual([])
  })

  test('have examples that typecheck', () => {
    const checked = spawnSync('bun', ['check', '--no-script'], { cwd: packageRoot, encoding: 'utf8' })

    expect(checked.stdout + checked.stderr).toContain('No type errors')
    expect(checked.status).toBe(0)
  })
})

describe('the Runner guide', () => {
  test('lists what every Environment reaches with nothing set; run generate:default-hosts when it fails', () => {
    const guide = read(defaultHostsGuide)

    expect(guide).toBe(withDefaultHosts(guide))
  })
})

describe('the shipped Steps page', () => {
  test("lists every Step the manifests declare, and the CLI each Loop's; run generate when it fails", async () => {
    const { steps, byLoop } = await Effect.runPromise(shippedSteps)

    expect(read(generated.page)).toBe(stepsPage(steps))
    expect(read(generated.fork)).toBe(forkSteps(byLoop))
  })
})

describe('the Loop pages', () => {
  test('say what each shipped Loop declares; run generate:loops when it fails', async () => {
    const pages = await Effect.runPromise(loopPages)

    expect(readdirSync(path.join(repositoryRoot, loopPagesDirectory)).toSorted()).toEqual([...pages.keys()].toSorted())

    for (const [file, page] of pages) expect(read(path.join(loopPagesDirectory, file))).toBe(page)
  })
})

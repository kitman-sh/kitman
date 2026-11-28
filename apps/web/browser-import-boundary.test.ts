import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { verifyBrowserImportBoundary } from './browser-import-boundary'

const fixtures: string[] = []

afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true })
})

function boundaryFixture() {
  const root = mkdtempSync(join(tmpdir(), 'kitman-browser-boundary-'))
  fixtures.push(root)
  mkdirSync(join(root, 'packages/core/src'), { recursive: true })
  mkdirSync(join(root, 'apps/web/app'), { recursive: true })
  writeFileSync(
    join(root, 'packages/core/package.json'),
    JSON.stringify({ exports: { './browser': './src/browser.ts' } })
  )
  writeFileSync(join(root, 'packages/core/src/browser.ts'), 'export const browserSafe = true\n')
  writeFileSync(join(root, 'apps/web/app/index.ts'), 'export const page = true\n')

  return root
}

describe('verifyBrowserImportBoundary emitted graph', () => {
  it('rejects a transitive Node-only import from the browser entry', () => {
    const root = boundaryFixture()
    writeFileSync(join(root, 'packages/core/src/browser.ts'), "export * from './catalog'\n")
    writeFileSync(join(root, 'packages/core/src/catalog.ts'), "export * from './server-only'\n")
    writeFileSync(join(root, 'packages/core/src/server-only.ts'), "import { createHash } from 'node:crypto'\n")

    expect(() => verifyBrowserImportBoundary(root)).toThrow(
      /packages\/core\/src\/browser\.ts -> packages\/core\/src\/catalog\.ts -> packages\/core\/src\/server-only\.ts imports Node-only module node:crypto/
    )
  })

  it('rejects a Node-only import reached through a side-effect import', () => {
    const root = boundaryFixture()
    writeFileSync(join(root, 'packages/core/src/browser.ts'), "import './server-only'\n")
    writeFileSync(join(root, 'packages/core/src/server-only.ts'), "import { createHash } from 'node:crypto'\n")

    expect(() => verifyBrowserImportBoundary(root)).toThrow(/imports Node-only module node:crypto/)
  })

  it('follows TypeScript sources imported with JavaScript extensions', () => {
    const root = boundaryFixture()
    writeFileSync(join(root, 'packages/core/src/browser.ts'), "export * from './catalog.js'\n")
    writeFileSync(join(root, 'packages/core/src/catalog.ts'), "import { createHash } from 'node:crypto'\n")

    expect(() => verifyBrowserImportBoundary(root)).toThrow(/imports Node-only module node:crypto/)
  })

  it('follows TSX directory index modules', () => {
    const root = boundaryFixture()
    mkdirSync(join(root, 'packages/core/src/catalog'))
    writeFileSync(join(root, 'packages/core/src/browser.ts'), "export * from './catalog'\n")
    writeFileSync(join(root, 'packages/core/src/catalog/index.tsx'), "import { createHash } from 'node:crypto'\n")

    expect(() => verifyBrowserImportBoundary(root)).toThrow(/imports Node-only module node:crypto/)
  })

  it('rejects a Node-only marker in the emitted client graph', () => {
    const root = boundaryFixture()
    const client = join(root, 'client')
    const server = join(root, 'server')
    mkdirSync(client)
    mkdirSync(server)
    writeFileSync(join(client, 'entry.js'), 'const boundary = "createHash"\n')
    writeFileSync(join(server, 'entry.mjs'), 'const serverHash = "createHash"\n')

    expect(() =>
      verifyBrowserImportBoundary(root, {
        inspectClientGraph: true,
        clientGraphDirectory: client,
        serverGraphDirectory: server
      })
    ).toThrow(/forbidden emitted client boundary reference: .*entry\.js: createHash/)
  })

  it('rejects an absent production client graph', () => {
    const root = boundaryFixture()
    const server = join(root, 'apps/web/.nuxt/dist/server')
    mkdirSync(server, { recursive: true })
    writeFileSync(join(server, 'entry.mjs'), 'const serverHash = "createHash"\n')

    expect(() => verifyBrowserImportBoundary(root, { inspectClientGraph: true })).toThrow(
      /Nuxt emitted graph is missing: apps\/web\/.nuxt\/dist\/client/
    )
  })

  it('uses Nuxt’s default buildDir for the emitted graph', () => {
    const root = boundaryFixture()
    const client = join(root, 'apps/web/.nuxt/dist/client')
    const server = join(root, 'apps/web/.nuxt/dist/server')
    mkdirSync(client, { recursive: true })
    mkdirSync(server, { recursive: true })
    writeFileSync(join(client, 'entry.js'), 'const boundary = "browser-safe"\n')
    writeFileSync(join(server, 'entry.mjs'), 'const serverHash = "createHash"\n')

    expect(verifyBrowserImportBoundary(root, { inspectClientGraph: true }).serverOnlyReferences).toEqual([
      expect.stringContaining('entry.mjs: createHash')
    ])
  })

  it('uses Nuxt’s cache buildDir for the emitted graph', () => {
    const root = boundaryFixture()
    const buildDir = join(root, 'node_modules/.cache/nuxt/.nuxt')
    const client = join(buildDir, 'dist/client')
    const server = join(buildDir, 'dist/server')
    mkdirSync(client, { recursive: true })
    mkdirSync(server, { recursive: true })
    writeFileSync(join(client, 'entry.js'), 'const boundary = "browser-safe"\n')
    writeFileSync(join(server, 'entry.mjs'), 'const serverHash = "createHash"\n')

    expect(verifyBrowserImportBoundary(root, { inspectClientGraph: true, buildDir }).serverOnlyReferences).toEqual([
      expect.stringContaining('entry.mjs: createHash')
    ])
  })

  it('permits Node-only markers in the emitted server graph', () => {
    const root = boundaryFixture()
    const client = join(root, 'client')
    const server = join(root, 'server')
    mkdirSync(client)
    mkdirSync(server)
    writeFileSync(join(client, 'entry.js'), 'const boundary = "browser-safe"\n')
    writeFileSync(join(server, 'entry.mjs'), 'const serverHash = "createHash"\n')

    expect(
      verifyBrowserImportBoundary(root, {
        inspectClientGraph: true,
        clientGraphDirectory: client,
        serverGraphDirectory: server
      }).serverOnlyReferences
    ).toEqual([expect.stringContaining('entry.mjs: createHash')])
  })
})

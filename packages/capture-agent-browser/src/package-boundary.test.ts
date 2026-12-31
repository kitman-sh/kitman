import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import * as Schema from 'effect/Schema'
import { describe, expect, it } from 'vitest'

const packageName = '@kitman-sh/capture-agent-browser'

const repoRoot = resolve(import.meta.dirname, '../../..')

const Manifest = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  devDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  peerDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  optionalDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
})

const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(Manifest))

const importPattern =
  /(?:import|export)[^'"]*?from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]|require\s*\(\s*['"]([^'"]+)['"]\s*\)/g

describe('@kitman-sh/capture-agent-browser package boundary', () => {
  it('is not depended on or imported by any other package under packages/ or apps/', () => {
    const dependencyViolations: string[] = []
    const importViolations: string[] = []

    for (const group of ['packages', 'apps']) {
      for (const entry of readdirSync(join(repoRoot, group), { withFileTypes: true })) {
        if (!entry.isDirectory()) continue

        const dir = join(repoRoot, group, entry.name)

        if (group === 'packages' && entry.name === 'capture-agent-browser') continue

        const manifestPath = join(dir, 'package.json')

        if (existsSync(manifestPath)) {
          const manifest = decodeManifest(readFileSync(manifestPath, 'utf8'))

          for (const field of [
            'dependencies',
            'devDependencies',
            'peerDependencies',
            'optionalDependencies'
          ] as const) {
            if (manifest[field]?.[packageName] !== undefined)
              dependencyViolations.push(`${group}/${entry.name}/package.json (${field})`)
          }
        }

        const srcDir = join(dir, 'src')

        if (!existsSync(srcDir)) continue

        for (const file of readdirSync(srcDir, { recursive: true, encoding: 'utf8' })) {
          if (!/\.(?:[cm]?ts|tsx|vue)$/u.test(file) || file.endsWith('.test.ts')) continue

          const source = readFileSync(join(srcDir, file), 'utf8')

          for (const match of source.matchAll(importPattern)) {
            const specifier = match[1] ?? match[2] ?? match[3] ?? match[4] ?? ''

            if (specifier === packageName || specifier.startsWith(`${packageName}/`))
              importViolations.push(`${group}/${entry.name}/src/${file}: ${specifier}`)
          }
        }
      }
    }

    expect(dependencyViolations).toEqual([])
    expect(importViolations).toEqual([])
  })
})

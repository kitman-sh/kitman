import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as RuntimeType from '@kitman/core/runtime-type'
import { parseSync, Visitor } from 'oxc-parser'
import { describe, expect, test } from 'vitest'

type Layer = 'domain' | 'application' | 'infrastructure'

const root = dirname(fileURLToPath(import.meta.url))

const isEffect = (specifier: string) => specifier === 'effect' || specifier.startsWith('effect/')

/** The layers each layer may reach, innermost first; anything not listed is outside the package. */
const reachable: Record<Layer, readonly Layer[]> = {
  domain: ['domain'],
  application: ['domain', 'application'],
  infrastructure: ['domain', 'application', 'infrastructure']
}

const isLayer = (name: string | undefined): name is Layer =>
  name === 'domain' || name === 'application' || name === 'infrastructure'

const layerOf = (specifier: string, file: string): Layer | 'outside' => {
  const name = specifier.startsWith('.')
    ? relative(root, resolve(dirname(file), specifier)).split('/')[0]
    : /^@kitman\/tasks\/(\w+)$/.exec(specifier)?.[1]

  return isLayer(name) ? name : 'outside'
}

const importsOf = (file: string, source: string) => {
  const specifiers: string[] = []
  const { program } = parseSync(file, source, { lang: 'ts', sourceType: 'module' })

  new Visitor({
    ImportDeclaration: node => void specifiers.push(node.source.value),
    ExportNamedDeclaration: node => void (node.source && specifiers.push(node.source.value)),
    ExportAllDeclaration: node => void specifiers.push(node.source.value),
    ImportExpression: node =>
      void (
        node.source.type === 'Literal' &&
        RuntimeType.isString(node.source.value) &&
        specifiers.push(node.source.value)
      )
  }).visit(program)

  return specifiers
}

/** The imports in `source` that `layer` may not make. */
const violations = (layer: Layer, file: string, source: string) =>
  importsOf(file, source).filter(specifier => {
    const target = layerOf(specifier, file)

    if (target !== 'outside') return !reachable[layer].includes(target)

    return layer !== 'infrastructure' && !isEffect(specifier)
  })

const sourcesOf = (layer: Layer): string[] =>
  readdirSync(join(root, layer), { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('.ts') && !/\.test\.ts$|test-support\.ts$/.test(name))
    .map(name => join(root, layer, name))

describe('@kitman/tasks layer boundary', () => {
  test('flags an inner layer importing an outer one, and the domain importing anything but effect', () => {
    const domainFile = join(root, 'domain', 'team.ts')
    const applicationFile = join(root, 'application', 'team-commands.ts')

    expect(
      violations('domain', domainFile, "import { tasks } from '@kitman/db'\nimport * as Schema from 'effect/Schema'")
    ).toEqual(['@kitman/db'])
    expect(violations('domain', domainFile, "import { TeamCommands } from '../application/team-commands'")).toEqual([
      '../application/team-commands'
    ])
    expect(
      violations('application', applicationFile, "import { TeamRecords } from '../infrastructure/team-records'")
    ).toEqual(['../infrastructure/team-records'])
    expect(violations('application', applicationFile, "import { Team } from '../domain/team'")).toEqual([])
  })

  for (const layer of ['domain', 'application', 'infrastructure'] as const)
    test(`keeps the ${layer} layer's imports inside its boundary`, () => {
      const files = sourcesOf(layer)

      expect(files.length).toBeGreaterThan(0)
      expect(
        files.flatMap(file =>
          violations(layer, file, readFileSync(file, 'utf8')).map(specifier => `${relative(root, file)}: ${specifier}`)
        )
      ).toEqual([])
    })
})

import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { launchPrefixes } from '@kitman/core/run-outline'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { parseSync, type Node } from 'oxc-parser'
import { hostSteps } from '../../loop/activities'
import { graphOf, outlineSteps, readLoopOutlines } from './index'
import { lentSteps, sdkForms } from './lent'

describe('lentSteps', () => {
  it.effect('lists every function the SDK exports that takes a Step name and reaches takeStep', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = path.resolve(import.meta.dirname, '../../loop')
      const bodies = new Map<string, string>()
      const exported = new Set<string>()
      const named = new Set<string>()
      const hostSteps = new Set<string>()

      const takesName = (node: Node) =>
        (node.type === 'FunctionDeclaration' || node.type === 'ArrowFunctionExpression') &&
        node.params.some(param => param.type === 'Identifier' && param.name === 'name')

      for (const file of yield* fs.readDirectory(directory)) {
        if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue
        const source = yield* fs.readFileString(path.join(directory, file))

        for (const statement of parseSync(file, source).program.body) {
          const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement

          if (declaration?.type === 'FunctionDeclaration' && declaration.id !== null) {
            bodies.set(
              declaration.id.name,
              (bodies.get(declaration.id.name) ?? '') + source.slice(declaration.start, declaration.end)
            )

            if (statement.type === 'ExportNamedDeclaration') exported.add(declaration.id.name)

            if (takesName(declaration)) named.add(declaration.id.name)
          }

          if (declaration?.type !== 'VariableDeclaration') continue

          for (const declarator of declaration.declarations)
            if (declarator.id.type === 'Identifier' && declarator.init !== null) {
              const { init } = declarator

              bodies.set(declarator.id.name, source.slice(init.start, init.end))

              if (statement.type === 'ExportNamedDeclaration') exported.add(declarator.id.name)

              if (takesName(init)) named.add(declarator.id.name)

              if (
                init.type === 'CallExpression' &&
                init.callee.type === 'Identifier' &&
                init.callee.name === 'defineStep'
              )
                hostSteps.add(declarator.id.name)

              // A host Step's function is its definition's `step`, as `export const note = NoteStep.step`.
              if (
                init.type === 'MemberExpression' &&
                init.object.type === 'Identifier' &&
                init.property.type === 'Identifier' &&
                init.property.name === 'step'
              )
                named.add(declarator.id.name)
            }
        }
      }

      const reaching = new Set([
        'takeStep',
        ...[...hostSteps].flatMap(step => [`${step}.step`, `${step}.stepForKitman`])
      ])

      for (let grew = true; grew;) {
        grew = false

        for (const [name, body] of bodies)
          if (!reaching.has(name) && [...reaching].some(callee => body.includes(`${callee}(`) || body === callee)) {
            reaching.add(name)
            grew = true
          }
      }

      const steps = [...exported]
        .filter(name => reaching.has(name) && named.has(name) && name !== 'takeStep')
        .toSorted()

      expect(steps).toEqual([...lentSteps.keys(), sdkForms.call, sdkForms.first].toSorted())
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('reads each Step the SDK defines with step, its own Steps nested in its node', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = path.resolve(import.meta.dirname, '../../loop')
      const sources: Record<string, string> = {}
      const defined: string[] = []

      for (const file of yield* fs.readDirectory(directory)) {
        if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue
        const source = yield* fs.readFileString(path.join(directory, file))

        sources[`sdk/loop/${file}`] = source

        for (const statement of parseSync(file, source).program.body) {
          if (statement.type !== 'ExportNamedDeclaration' || statement.declaration?.type !== 'VariableDeclaration')
            continue

          for (const declarator of statement.declaration.declarations)
            if (
              declarator.id.type === 'Identifier' &&
              declarator.init?.type === 'CallExpression' &&
              declarator.init.callee.type === 'Identifier' &&
              declarator.init.callee.name === sdkForms.step
            )
              defined.push(declarator.id.name)
        }
      }

      const outline = readLoopOutlines(
        graphOf({
          ...sources,
          'kitman.config.ts': `import { defineKit, defineLoop } from '@kitman-sh/sdk/loop'
import * as sdk from '@kitman-sh/sdk/loop'

export default defineKit({
  loops: [defineLoop({ id: 'loop', run: () => Effect.gen(function* () {
${defined.map(name => `    yield* sdk.${name}({})`).join('\n')}
  }) })]
})
`
        })
      ).get('loop')

      const steps = (outline ?? []).filter(node => node.kind === 'step')

      expect(defined).not.toEqual([])
      expect(steps.map(node => node.step)).toEqual(defined)

      for (const step of steps) {
        expect(step).toMatchObject({ defined: true })
        expect(outlineSteps(step.outline ?? [])).not.toEqual([])
      }
    }).pipe(Effect.provide(BunServices.layer))
  )
})

describe('launchPrefixes', () => {
  it.effect("holds what every Step's Activity is named under, and no version scheme's own Activity", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = path.resolve(import.meta.dirname, '../../loop')
      const prefixes = new Set<string>(hostSteps.map(({ kind }) => kind))

      for (const { id, kind } of hostSteps) if (lentSteps.has(id)) expect(launchPrefixes.get(kind)).toContain(id)

      for (const file of yield* fs.readDirectory(directory)) {
        if (!file.endsWith('.ts') || file.includes('.test.') || file === 'version-scheme.ts') continue
        const source = yield* fs.readFileString(path.join(directory, file))

        for (const [, prefix] of source.matchAll(
          /(?:takeStep\(\s*\w+,\s*'|name: `|(?:DurableDeferred\.make|agentDeferredNamed)\(`)(\w+)(?:'|\/\$\{)/gu
        ))
          if (prefix !== undefined && prefix !== 'first') prefixes.add(prefix)

        for (const [, prefix] of source.matchAll(/`(\w+)\/\$\{step\}/gu))
          if (prefix !== undefined && prefix !== 'first') prefixes.add(prefix)
      }

      expect([...launchPrefixes.keys()].toSorted()).toEqual([...prefixes].toSorted())
      // nextEvents reads under next_events and, once woken, under next_events_again.
      expect([...new Set([...launchPrefixes.values()].flat())].toSorted()).toEqual(
        [
          ...lentSteps.keys(),
          sdkForms.call,
          sdkForms.agent,
          'agentWork',
          'agentWorkOnce',
          'suggestVerification'
        ].toSorted()
      )
    }).pipe(Effect.provide(BunServices.layer))
  )
})

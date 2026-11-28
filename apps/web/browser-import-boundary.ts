import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSync, Visitor, type Expression, type ImportDeclaration } from 'oxc-parser'

type RuntimeModuleReference = {
  readonly specifier: string
}

type VerifyOptions = {
  readonly inspectClientGraph?: boolean
  readonly buildDir?: string
  readonly clientGraphDirectory?: string
  readonly serverGraphDirectory?: string
}

const browserSourceExtensions = new Set(['.js', '.jsx', '.ts', '.tsx', '.vue'])

const excludedWebDirectories = new Set(['.nuxt', '.output', 'e2e', 'node_modules', 'server'])

const excludedWebFiles = new Set(['content.config.ts', 'nuxt.config.ts', 'playwright.config.ts'])

const clientBoundaryMarkers = ['node:crypto', 'createHash', 'sync-kit', '__vite-browser-external'] as const

const scriptDirectory = dirname(fileURLToPath(import.meta.url))

function sourceFiles(directory: string): string[] {
  const files: string[] = []

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && excludedWebDirectories.has(entry.name)) continue

    const path = join(directory, entry.name)

    if (entry.isDirectory()) {
      files.push(...sourceFiles(path))
      continue
    }

    if (!browserSourceExtensions.has(extname(entry.name))) continue

    if (excludedWebFiles.has(entry.name) || /\.(?:test|spec)\.[^.]+$/.test(entry.name)) continue
    files.push(path)
  }

  return files
}

function sourceForParser(file: string): string {
  const source = readFileSync(file, 'utf8')

  if (extname(file) !== '.vue') return source

  return [...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(match => match[1]).join('\n')
}

function parserLanguage(file: string): 'js' | 'ts' | 'tsx' {
  if (extname(file) === '.vue' || extname(file) === '.tsx' || extname(file) === '.jsx') return 'tsx'

  if (extname(file) === '.js') return 'js'

  return 'ts'
}

function isRuntimeImport(declaration: ImportDeclaration): boolean {
  if (declaration.importKind === 'type') return false

  if (declaration.specifiers.length === 0) return true

  return declaration.specifiers.some(
    specifier => specifier.type !== 'ImportSpecifier' || specifier.importKind !== 'type'
  )
}

function stringLiteralValue(expression: Expression | undefined): string | undefined {
  return expression?.type === 'Literal' && RuntimeType.isString(expression.value) ? expression.value : undefined
}

function runtimeModuleReferences(file: string): RuntimeModuleReference[] {
  const { program } = parseSync(file, sourceForParser(file), { lang: parserLanguage(file), sourceType: 'module' })
  const references: RuntimeModuleReference[] = []

  const add = (specifier: string | undefined) => {
    if (specifier !== undefined) references.push({ specifier })
  }

  new Visitor({
    ImportDeclaration: node => {
      if (isRuntimeImport(node)) add(node.source.value)
    },
    ExportNamedDeclaration: node => {
      if (node.exportKind !== 'type' && node.source) add(node.source.value)
    },
    ExportAllDeclaration: node => {
      if (node.exportKind !== 'type') add(node.source.value)
    },
    TSImportEqualsDeclaration: node => {
      if (node.importKind !== 'type' && node.moduleReference.type === 'TSExternalModuleReference')
        add(node.moduleReference.expression.value)
    },
    ImportExpression: node => add(stringLiteralValue(node.source)),
    CallExpression: node => {
      const [argument] = node.arguments

      if (node.callee.type === 'Identifier' && node.callee.name === 'require' && argument?.type !== 'SpreadElement')
        add(stringLiteralValue(argument))
    }
  }).visit(program)

  return references
}

function nodeOnlySpecifier(specifier: string): boolean {
  return specifier === 'node:crypto' || /^(?:@kitman\/core\/)?(?:src\/)?(?:sync-kit|runner-trust)$/.test(specifier)
}

function resolveExportTargets<ValueType>(value: ValueType): string[] {
  if (RuntimeType.isString(value)) return [value]

  if (Array.isArray(value)) return value.flatMap(resolveExportTargets)

  if (!value || !RuntimeType.isObject(value)) return []

  const activeConditions = new Set(['browser', 'import', 'default'])
  const targets: string[] = []

  for (const [condition, target] of Object.entries(value)) {
    if (condition.startsWith('.') || !activeConditions.has(condition)) continue
    targets.push(...resolveExportTargets(target))
  }

  return targets
}

function resolveModuleFile(path: string): string | undefined {
  const extension = extname(path)
  const withoutJavaScriptExtension = /\.[cm]?jsx?$/.test(extension) ? path.slice(0, -extension.length) : path

  const candidates = [
    path,
    ...(withoutJavaScriptExtension === path
      ? []
      : [
          `${withoutJavaScriptExtension}.ts`,
          `${withoutJavaScriptExtension}.tsx`,
          `${withoutJavaScriptExtension}.mts`,
          `${withoutJavaScriptExtension}.cts`
        ]),
    `${path}.ts`,
    `${path}.tsx`,
    `${path}.js`,
    `${path}.jsx`,
    `${path}.vue`,
    `${path}.mjs`,
    `${path}.cjs`,
    `${path}.mts`,
    `${path}.cts`,
    join(path, 'index.ts'),
    join(path, 'index.tsx'),
    join(path, 'index.js'),
    join(path, 'index.jsx'),
    join(path, 'index.vue'),
    join(path, 'index.mts'),
    join(path, 'index.cts'),
    join(path, 'index.mjs'),
    join(path, 'index.cjs')
  ]

  return candidates.find(candidate => {
    try {
      return statSync(candidate).isFile()
    } catch {
      return false
    }
  })
}

function resolveBrowserEntry(rootDirectory: string, errors: string[]): string | undefined {
  const packageRoot = join(rootDirectory, 'packages/core')
  const packagePath = join(packageRoot, 'package.json')

  const packageJson: JsonValue = JSON.parse(readFileSync(packagePath, 'utf8'))
  const exports = RuntimeType.isJsonObject(packageJson) ? packageJson.exports : undefined

  const exportTargets = resolveExportTargets(
    RuntimeType.isJsonObject(exports) ? exports['./browser'] : undefined
  ).filter(target => target.startsWith('./'))

  if (exportTargets.length === 0) {
    errors.push('packages/core must expose a resolvable ./browser export')

    return undefined
  }

  for (const exportTarget of exportTargets) {
    const entry = resolveModuleFile(resolve(packageRoot, exportTarget))

    if (entry !== undefined) return entry
  }

  errors.push(`packages/core ./browser export does not resolve any fallback: ${exportTargets.join(', ')}`)

  return undefined
}

function verifyBrowserSources(rootDirectory: string, errors: string[]) {
  const browserRoot = join(rootDirectory, 'apps/web')

  for (const file of sourceFiles(browserRoot)) {
    const relativeFile = relative(rootDirectory, file)

    for (const reference of runtimeModuleReferences(file)) {
      if (reference.specifier === '@kitman/core') {
        errors.push(`${relativeFile} has a runtime import from @kitman/core; use @kitman/core/browser`)
      }

      if (nodeOnlySpecifier(reference.specifier)) {
        errors.push(`${relativeFile} imports Node-only module ${reference.specifier}`)
      }
    }
  }
}

function verifyBrowserEntryImports(rootDirectory: string, entry: string | undefined, errors: string[]) {
  if (entry === undefined) return

  const visited = new Set<string>()

  function visit(file: string, chain: readonly string[]) {
    if (visited.has(file)) return
    visited.add(file)

    for (const reference of runtimeModuleReferences(file)) {
      const nextChain = [...chain, relative(rootDirectory, file)]

      if (nodeOnlySpecifier(reference.specifier)) {
        errors.push(`${nextChain.join(' -> ')} imports Node-only module ${reference.specifier}`)
        continue
      }

      if (!reference.specifier.startsWith('.')) continue

      const target = resolveModuleFile(resolve(dirname(file), reference.specifier))

      if (target !== undefined) visit(target, nextChain)
    }
  }

  visit(entry, [])
}

function emittedJavaScriptFiles(directory: string): string[] {
  const files: string[] = []

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)

    if (entry.isDirectory()) {
      files.push(...emittedJavaScriptFiles(path))
      continue
    }

    if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) files.push(path)
  }

  return files
}

function emittedGraphMarkers(rootDirectory: string, directory: string, errors: string[]): string[] {
  let files: string[]

  try {
    files = emittedJavaScriptFiles(directory)
  } catch {
    errors.push(`Nuxt emitted graph is missing: ${relative(rootDirectory, directory)}`)

    return []
  }

  const references: string[] = []

  for (const file of files) {
    const source = readFileSync(file, 'utf8')
    const markers = clientBoundaryMarkers.filter(marker => source.includes(marker))

    if (markers.length > 0) references.push(`${relative(rootDirectory, file)}: ${markers.join(', ')}`)
  }

  return references
}

function verifyEmittedClientGraph(rootDirectory: string, errors: string[], options: VerifyOptions): string[] {
  const buildDir =
    options.buildDir === undefined ? join(rootDirectory, 'apps/web/.nuxt') : resolve(rootDirectory, options.buildDir)

  const clientDirectory = options.clientGraphDirectory ?? join(buildDir, 'dist/client')
  const serverDirectory = options.serverGraphDirectory ?? join(buildDir, 'dist/server')
  const clientReferences = emittedGraphMarkers(rootDirectory, clientDirectory, errors)

  for (const reference of clientReferences) {
    errors.push(`forbidden emitted client boundary reference: ${reference}`)
  }

  return emittedGraphMarkers(rootDirectory, serverDirectory, errors)
}

export function verifyBrowserImportBoundary(
  rootDirectory = resolve(scriptDirectory, '..', '..'),
  options: VerifyOptions = {}
) {
  const errors: string[] = []
  const browserEntry = resolveBrowserEntry(rootDirectory, errors)
  let serverOnlyReferences: string[] = []

  verifyBrowserSources(rootDirectory, errors)
  verifyBrowserEntryImports(rootDirectory, browserEntry, errors)

  if (options.inspectClientGraph === true)
    serverOnlyReferences = verifyEmittedClientGraph(rootDirectory, errors, options)

  if (errors.length > 0) {
    throw new Error(['Browser import boundary check failed:', ...errors.map(error => `- ${error}`)].join('\n'))
  }

  return {
    browserEntry,
    serverOnlyReferences,
    message:
      options.inspectClientGraph === true
        ? `Browser import boundary verified: forbidden emitted client references: none; server-only emitted references: ${serverOnlyReferences.length === 0 ? 'none' : serverOnlyReferences.join(' | ')}`
        : 'Browser import boundary verified: runtime browser imports use @kitman/core/browser.'
  }
}

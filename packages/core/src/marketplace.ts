import { parse } from '@babel/parser'
import { traverseFast, type CallExpression, type Node, type ObjectExpression, type Program } from '@babel/types'
import * as Schema from 'effect/Schema'
import { Id } from './common'
import { ProjectUpdateLoopSlug } from './mission-persisted-values'

const Name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))

const Identifier = Schema.String.check(Schema.isPattern(/^[A-Za-z_$][\w$]*$/u))

/** An npm package name, scoped or not. */
const KitName = Schema.String.check(Schema.isPattern(/^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/u))

/**
 * A Kit in npm, which Add installs, or in git, which Add lists in the deployed Kit by merge request; Kitman keeps no
 * copy of it (ADR-0071).
 */
export const MarketplaceReference = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,79}$/u)),
  kind: Schema.Literal('kit'),
  name: Name,
  publisher: Name,
  description: Schema.String.check(Schema.isMaxLength(1000)),
  category: Name,
  /** The name a configuration depends on it by. */
  package: KitName,
  source: Schema.Union([
    Schema.Struct({ type: Schema.Literal('npm'), version: Schema.optionalKey(Name) }),
    Schema.Struct({
      type: Schema.Literal('git'),
      url: Schema.String.check(Schema.isPattern(/^https:\/\/\S+$/u)),
      ref: Schema.optionalKey(Name)
    })
  ]),
  /** The Loops it provides, each by its id and the name the package exports it under. */
  loops: Schema.Array(Schema.Struct({ id: Name, export: Identifier }))
})

export type MarketplaceReference = typeof MarketplaceReference.Type

export const MarketplaceReferences = Schema.Array(MarketplaceReference)

/** Kitman's official Kits. */
export const officialMarketplaceReferences: readonly MarketplaceReference[] = [
  {
    id: 'kitman-software-engineering',
    kind: 'kit',
    name: 'Software Engineering',
    publisher: 'Kitman',
    description:
      'Everything for building software: the Build, Review, Plan, Research, Release and other Loops, their Agents and the skills they use. A new Workspace installs it.',
    category: 'Engineering',
    package: '@kitman-sh/software-engineering',
    source: { type: 'npm' },
    loops: [
      { id: 'build', export: 'build' },
      { id: 'deploy', export: 'deploy' },
      { id: 'errand', export: 'errand' },
      { id: 'file-tasks', export: 'fileTasks' },
      { id: 'firewatch', export: 'firewatch' },
      { id: 'hillclimb', export: 'hillclimb' },
      { id: 'hindsight', export: 'hindsight' },
      { id: 'plan', export: 'plan' },
      { id: ProjectUpdateLoopSlug.literal, export: 'missionUpdate' },
      { id: 'release', export: 'release' },
      { id: 'research', export: 'research' },
      { id: 'review', export: 'review' },
      { id: 'conductor', export: 'conductor' },
      { id: 'sweep', export: 'sweep' },
      { id: 'tidy', export: 'tidy' }
    ]
  },
  {
    id: 'kitman-go-to-market',
    kind: 'kit',
    name: 'Go-to-Market',
    publisher: 'Kitman',
    description: 'Copywriting, marketing psychology and SEO audits.',
    category: 'Process',
    package: '@kitman-sh/go-to-market',
    source: { type: 'npm' },
    loops: []
  }
]

export const MarketplaceItemKind = Schema.Literal('kit')

export type MarketplaceItemKind = typeof MarketplaceItemKind.Type

export const MarketplaceItemState = Schema.Union([
  Schema.Struct({ state: Schema.Literal('add') }),
  /** `url` is absent only while Kitman is still opening it. */
  Schema.Struct({
    state: Schema.Literal('merge_request_open'),
    forge: Name,
    url: Schema.optionalKey(Schema.String),
    number: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({ state: Schema.Literal('added') }),
  /** An npm Kit installed on the target; `problem` is why its last check left it at `version`. */
  Schema.Struct({
    state: Schema.Literal('installed'),
    /** Absent until an install carried over from the old Kit model is first resolved. */
    version: Schema.optionalKey(Name),
    pinnedVersion: Schema.optionalKey(Name),
    problem: Schema.optionalKey(Schema.String),
    /** The person its Loops act for; with nobody, they start only once someone Adds it again. */
    actsFor: Schema.optionalKey(Schema.String)
  })
])

export type MarketplaceItemState = typeof MarketplaceItemState.Type

export const MarketplaceItem = Schema.Struct({
  id: Schema.String,
  kind: MarketplaceItemKind,
  name: Name,
  publisher: Name,
  description: Schema.String,
  category: Name,
  /** Where it comes from, such as `npm @kitman-sh/software-engineering`. */
  source: Schema.String,
  /** How a referenced Kit is added: installed from npm by its name, or by merge request from git; absent for the old model. */
  reference: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal('npm'), name: KitName }),
      Schema.Struct({ type: Schema.Literal('git') })
    ])
  ),
  status: MarketplaceItemState
})

export type MarketplaceItem = typeof MarketplaceItem.Type

export const MarketplaceList = Schema.Struct({ items: Schema.Array(MarketplaceItem) })

export type MarketplaceList = typeof MarketplaceList.Type

/** Adds an item to the Workspace, or to one of its Teams. */
export const MarketplaceAdd = Schema.Struct({
  kind: MarketplaceItemKind,
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  teamId: Schema.optionalKey(Id)
})

export type MarketplaceAdd = typeof MarketplaceAdd.Type

export const referenceSource = (reference: MarketplaceReference) =>
  reference.source.type === 'npm'
    ? `npm ${reference.package}${reference.source.version === undefined ? '' : `@${reference.source.version}`}`
    : `${reference.source.url}${reference.source.ref === undefined ? '' : `#${reference.source.ref}`}`

const dependencyOn = (reference: MarketplaceReference) =>
  reference.source.type === 'npm'
    ? (reference.source.version ?? 'latest')
    : `git+${reference.source.url}${reference.source.ref === undefined ? '' : `#${reference.source.ref}`}`

const withDependency = (packageJson: string, reference: MarketplaceReference) => {
  const manifest: { dependencies?: Record<string, string> } = JSON.parse(packageJson)

  if (manifest.dependencies?.[reference.package] !== undefined) return undefined

  const indent = /^([ \t]+)"/mu.exec(packageJson)?.[1] ?? '  '

  return `${JSON.stringify(
    { ...manifest, dependencies: { ...manifest.dependencies, [reference.package]: dependencyOn(reference) } },
    null,
    indent
  )}\n`
}

const parsed = (source: string) => {
  try {
    return parse(source, { sourceType: 'module', plugins: ['typescript'], createParenthesizedExpressions: true })
      .program
  } catch {
    return undefined
  }
}

const defineKitCall = (program: Program) => {
  let call: CallExpression | undefined

  traverseFast(program, node => {
    if (node.type !== 'CallExpression' || node.callee.type !== 'Identifier' || node.callee.name !== 'defineKit')
      return undefined

    call = node

    return traverseFast.stop
  })

  return call
}

type Edit = { readonly start: number; readonly end: number; readonly text: string }

const span = (node: Node) => ({ start: node.start ?? 0, end: node.end ?? 0 })

const notListTypes = new Set([
  'NumericLiteral',
  'StringLiteral',
  'BooleanLiteral',
  'NullLiteral',
  'BigIntLiteral',
  'RegExpLiteral',
  'TemplateLiteral',
  'ObjectExpression',
  'ArrowFunctionExpression',
  'FunctionExpression',
  'ClassExpression'
])

/** Whether `node` can be seen not to evaluate to a list; an expression computed at load could still be one. */
const isNotList = (node: Node): boolean =>
  node.type === 'ParenthesizedExpression'
    ? isNotList(node.expression)
    : notListTypes.has(node.type) || (node.type === 'Identifier' && node.name === 'undefined')

/** The edit that extends `kit` first in the configuration `argument` evaluates to; undefined when its extends is not a list. */
const effectiveExtends = (properties: ObjectExpression['properties']) =>
  properties.findLast(
    property =>
      property.type === 'SpreadElement' ||
      property.computed ||
      (property.key.type === 'Identifier'
        ? property.key.name
        : property.key.type === 'StringLiteral' && property.key.value) === 'extends'
  )

const extendsEdit = (config: string, argument: Node, kit: string): Edit | undefined => {
  const { start, end } = span(argument)
  const given = config.slice(start, end)

  const whole = {
    start,
    end,
    text:
      argument.type === 'Identifier'
        ? `{ ...${given}, extends: [${kit}, ...(${given}.extends ?? [])] }`
        : `(config => ({ ...config, extends: [${kit}, ...(config.extends ?? [])] }))(${given})`
  }

  if (argument.type !== 'ObjectExpression') return isNotList(argument) ? undefined : whole

  const property = effectiveExtends(argument.properties)

  if (property === undefined) {
    const [first] = argument.properties

    if (first === undefined) return { start, end, text: `{ extends: [${kit}] }` }
    const at = span(first).start
    const indent = /\n([ \t]*)$/u.exec(config.slice(start + 1, at))?.[1]

    return { start: at, end: at, text: indent === undefined ? `extends: [${kit}], ` : `extends: [${kit}],\n${indent}` }
  }

  if (property.type !== 'ObjectProperty' || property.computed) return whole

  const value = span(property.value)

  if (isNotList(property.value)) return undefined

  if (property.value.type !== 'ArrayExpression')
    return { ...value, text: `[${kit}, ...${config.slice(value.start, value.end)}]` }

  const at = value.start + 1
  const indent = /^\n([ \t]*)/u.exec(config.slice(at))?.[1]

  return {
    start: at,
    end: at,
    text: indent !== undefined ? `\n${indent}${kit},` : property.value.elements.length === 0 ? kit : `${kit}, `
  }
}

const importEdit = (config: string, program: Program, statement: string): Edit => {
  const imported = program.body.findLast(node => node.type === 'ImportDeclaration')

  if (imported === undefined) return { start: 0, end: 0, text: `${statement}\n` }

  const { end } = span(imported)
  const lineEnd = config.indexOf('\n', end)
  const rest = config.slice(end, lineEnd === -1 ? config.length : lineEnd)
  const endsLine = /^[ \t]*(?:\/\/.*)?$/u.test(rest)
  const at = endsLine ? end + rest.length : end

  return { start: at, end: at, text: `\n${statement}${endsLine ? '' : '\n'}` }
}

/** Words an import cannot bind, with the names Kitman's own edits use. */
const unbindable = new Set(
  'arguments await break case catch class config const continue debugger default defineKit delete do else enum eval export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof undefined var void while with yield'.split(
    ' '
  )
)

/** Matched as text, so a name only a comment or string uses still counts as taken. */
const kitIdentifier = (reference: MarketplaceReference, config: string) => {
  const words = reference.package.split(/[^A-Za-z0-9]+/u).filter(word => word !== '')
  const name = words.map((word, index) => (index === 0 ? word : `${word[0]?.toUpperCase()}${word.slice(1)}`)).join('')
  const base = /^[0-9]/u.test(name) || name === '' ? `kit${name}` : name

  const taken = (candidate: string) =>
    unbindable.has(candidate) || new RegExp(`(?<![\\w$])${candidate}(?![\\w$])`, 'u').test(config)

  let kit = base

  for (let suffix = 2; taken(kit); suffix++) kit = `${base}${suffix}`

  return kit
}

/** `config` importing the reference's Kit and extending it first; undefined when Kitman cannot place it. */
const withKit = (config: string, reference: MarketplaceReference) => {
  const program = parsed(config)

  if (program === undefined) return undefined

  const imported = program.body
    .flatMap(node =>
      node.type === 'ImportDeclaration' && node.source.value === reference.package ? node.specifiers : []
    )
    .find(specifier => specifier.type === 'ImportDefaultSpecifier')?.local.name

  const argument = defineKitCall(program)?.arguments[0]

  if (argument === undefined || argument.type === 'SpreadElement') return undefined

  const effective = argument.type === 'ObjectExpression' ? effectiveExtends(argument.properties) : undefined

  const listed =
    effective?.type === 'ObjectProperty' &&
    !effective.computed &&
    effective.value.type === 'ArrayExpression' &&
    effective.value.elements.some(element => element?.type === 'Identifier' && element.name === imported)

  if (listed) return config

  const kit = imported ?? kitIdentifier(reference, config)
  const extended = extendsEdit(config, argument, kit)

  if (extended === undefined) return undefined

  const edits =
    imported === undefined
      ? [extended, importEdit(config, program, `import ${kit} from '${reference.package}'`)]
      : [extended]

  const edited = edits
    .sort((a, b) => b.start - a.start)
    .reduce((text, edit) => `${text.slice(0, edit.start)}${edit.text}${text.slice(edit.end)}`, config)

  return parsed(edited) === undefined ? undefined : edited
}

const newConfig = (reference: MarketplaceReference) => {
  const kit = kitIdentifier(reference, '')

  return `import { defineKit } from '@kitman-sh/sdk/loop'
import ${kit} from '${reference.package}'

export default defineKit({
  extends: [${kit}]
})
`
}

/** The files a configuration merge request changes to add `reference`; `placed` is false when its Kit cannot be extended. */
export const addConfigReference = (
  files: { readonly packageJson: string; readonly config: string | undefined },
  reference: MarketplaceReference
) => {
  const packageJson = withDependency(files.packageJson, reference)

  const config = files.config === undefined ? newConfig(reference) : withKit(files.config, reference)

  return {
    placed: config !== undefined,
    changes: [
      ...(packageJson === undefined ? [] : [{ path: 'package.json', content: packageJson }]),
      ...(config === undefined || config === files.config ? [] : [{ path: 'kitman.config.ts', content: config }])
    ]
  }
}

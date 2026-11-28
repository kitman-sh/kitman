import * as Schema from 'effect/Schema'

export const DefaultStandardBranchTemplate = 'feature/{taskKey}'

export const DefaultEpicBranchTemplate = 'feature/{epicTaskKey}'

export const DefaultIsolatedChildBranchTemplate = 'feature/{epicTaskKey}-{taskKey}'

const TaskKeyPattern = /^[A-Z][A-Z0-9]{1,11}-[1-9][0-9]*$/

export const TaskKey = Schema.String.check(Schema.isPattern(new RegExp(TaskKeyPattern.source, 'u')))

const BranchTemplateTokenPattern = /\{(taskKey|epicTaskKey)\}/g

type BranchTemplateKind = 'standard' | 'epic' | 'isolated_child'

export type TaskKey = (typeof TaskKey)['Type']

export function validateBranchTemplate(template: string, kind: BranchTemplateKind) {
  if (template.trim() !== template || template.startsWith('/') || template.endsWith('/')) return false

  if (
    template.includes('..') ||
    template.includes('\\') ||
    template.includes('//') ||
    template.includes('@{') ||
    /\s/.test(template) ||
    !/^[A-Za-z0-9._/{}-]+$/.test(template) ||
    template.split('/').some(segment => segment.startsWith('.') || segment.endsWith('.lock'))
  )
    return false
  const tokens = [...template.matchAll(BranchTemplateTokenPattern)].map(match => match[1])
  const withoutTokens = template.replace(BranchTemplateTokenPattern, '')

  if (/[{}]/.test(withoutTokens)) return false

  if (kind === 'standard') return tokens.length === 1 && tokens[0] === 'taskKey'

  if (kind === 'epic') return tokens.length === 1 && tokens[0] === 'epicTaskKey'

  return tokens.length === 2 && tokens[0] === 'epicTaskKey' && tokens[1] === 'taskKey'
}

const rendered = (template: string, epicTaskKey: string, taskKey: string) =>
  template.replaceAll('{epicTaskKey}', epicTaskKey).replaceAll('{taskKey}', taskKey)

const nests = (names: readonly string[]) =>
  names.some((name, index) => names.some((other, at) => at !== index && other.startsWith(`${name}/`)))

/**
 * Whether two of a Team's templates name branches git cannot hold at once: a ref cannot also be a directory, so
 * `feature/KIT-1` and `feature/KIT-1/KIT-2` cannot both exist. A sub-task's and an epic's own branches are checked.
 */
export const branchTemplatesCollide = (templates: readonly string[]) =>
  nests(templates.map(template => rendered(template, 'KIT-1', 'KIT-2'))) ||
  nests(templates.map(template => rendered(template, 'KIT-1', 'KIT-1')))

export type Choice = { readonly groups: readonly string[]; readonly repositories: readonly string[] }

export function coveringGroup(fullPath: string, groups: readonly string[]) {
  return groups.find(group => fullPath.startsWith(`${group}/`))
}

export function effectiveChoice(choice: Choice): Choice {
  return {
    groups: choice.groups.filter(group => coveringGroup(group, choice.groups) === undefined),
    repositories: choice.repositories.filter(path => coveringGroup(path, choice.groups) === undefined)
  }
}

const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

export function choiceLabel(choice: Choice) {
  const parts = [
    ...(choice.groups.length > 0 ? [counted(choice.groups.length, 'group', 'groups')] : []),
    ...(choice.repositories.length > 0 ? [counted(choice.repositories.length, 'repository', 'repositories')] : [])
  ]

  return parts.length === 0 ? 'nothing' : parts.join(' and ')
}

export function selectAllState(choosable: number, chosen: number): boolean | 'indeterminate' {
  if (choosable === 0 || chosen === 0) return false

  return chosen >= choosable ? true : 'indeterminate'
}

/** One page of the loaded repositories; `more` is whether the forge has pages not loaded yet. */
export function repositoryPage<T>(items: readonly T[], requested: number, pageSize: number, more: boolean) {
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize))
  const page = Math.min(Math.max(1, requested), pageCount)

  return {
    items: items.slice((page - 1) * pageSize, page * pageSize),
    page,
    pageCount,
    label: `Page ${page} of ${pageCount}${more ? ' or more' : ''}`,
    hasPrevious: page > 1,
    hasNext: page < pageCount || more
  }
}

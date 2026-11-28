import * as RuntimeType from '@kitman/core/runtime-type'

/** Page-local Team key. */
export const routeTeamParameter = 'team'

type RouteQuery = { readonly [key: string]: string | null | readonly (string | null)[] | undefined }

type KeyedTeam = { readonly key: string }

type DirectoryTeam = KeyedTeam & { readonly id?: string | undefined }

/** Undefined means the page is workspace-wide. */
export function routeTeam<Team extends KeyedTeam>(input: {
  readonly query: RouteQuery
  readonly teams: readonly Team[]
}): Team | undefined {
  const key = routeTeamKey(input.query)

  return key === undefined ? undefined : input.teams.find(team => team.key === key)
}

export function routeTeamKey(query: RouteQuery) {
  const key = query[routeTeamParameter]

  return RuntimeType.isString(key) && key.length > 0 ? key : undefined
}

/** The route names a Team that cannot be told apart from none until the Teams have loaded. */
export function routeTeamPending(query: RouteQuery, teamsLoaded: boolean) {
  return !teamsLoaded && routeTeamKey(query) !== undefined
}

export function routeTeamQuery<Query extends RouteQuery>(
  query: Query,
  teamKey: string | undefined
): Omit<Query, typeof routeTeamParameter> & { readonly team?: string } {
  const { [routeTeamParameter]: _previous, ...rest } = query

  return teamKey === undefined ? rest : { ...rest, [routeTeamParameter]: teamKey }
}

/** A link to `path` that keeps the current page's Team. */
export function linkKeepingRouteTeam(path: string, query: RouteQuery) {
  return { path, query: routeTeamQuery({}, routeTeamKey(query)) }
}

const teamPagePrefix = '/work/teams/'

const taskPagePrefix = '/work/tasks/'

function teamPageKey(path: string) {
  if (!path.startsWith(teamPagePrefix)) return undefined

  const segment = path.slice(teamPagePrefix.length).split('/')[0] ?? ''

  return segment.length === 0 ? undefined : decodeURIComponent(segment)
}

/** The Team the open page works in, by a Team page's path or the `team` query, among the accessible Teams. */
export function routeWorkTeam<Team extends KeyedTeam>(input: {
  readonly path: string
  readonly query: RouteQuery
  readonly teams: readonly Team[]
}): Team | undefined {
  const key = teamPageKey(input.path) ?? routeTeamKey(input.query)

  return key === undefined ? undefined : input.teams.find(team => team.key === key)
}

/** Search reads the whole workspace but needs a Team gateway: the route's, else a member Team, else any accessible one. */
export function searchTeam<Team extends DirectoryTeam>(input: {
  readonly routeTeam: Team | undefined
  readonly memberTeams: readonly Team[]
  readonly accessibleTeams: readonly Team[]
}): Team | undefined {
  return [input.routeTeam, ...input.memberTeams, ...input.accessibleTeams].find(team => team?.id !== undefined)
}

/** Loop results resolve through the search Team, so they open in its layer. */
export function searchResultTo(result: { readonly kind: string; readonly to: string }, teamKey: string | undefined) {
  if (result.kind !== 'loop' || teamKey === undefined) return result.to

  return `${result.to}?${routeTeamParameter}=${encodeURIComponent(teamKey)}`
}

/** Undefined stays on the page. */
export function routeAfterWorkspaceSwitch<Query extends RouteQuery>(path: string, query: Query) {
  if (path.startsWith(teamPagePrefix) || path.startsWith(taskPagePrefix)) return { path: '/work/teams', query: {} }

  if (query[routeTeamParameter] === undefined) return undefined

  return { path, query: routeTeamQuery(query, undefined) }
}

/** The chosen Team while it belongs to the current workspace's Teams, else none. */
export function chosenTeamId(teamId: string, teams: readonly { readonly id: string }[]) {
  return teams.some(team => team.id === teamId) ? teamId : ''
}

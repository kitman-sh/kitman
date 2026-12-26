import { actionsOfJournal } from '@kitman-sh/sdk/loop'

const reportKinds: ReadonlySet<string> = new Set([
  'mission_standing',
  'mission_work',
  'project_activity',
  'draft_update'
])

/** The actions of a pm-mission test Run but its Mission Updates, which pm-update.test.ts covers. */
export const workActionsOf = (journal: Parameters<typeof actionsOfJournal>[0]) =>
  actionsOfJournal(journal).filter(({ entry }) => entry.kind !== 'update_drafted')

/** The Steps of a pm-mission test Run but those that report its Mission's health. */
export const workStepsOf = <Step extends { readonly name: string; readonly kind: string }>(steps: readonly Step[]) =>
  steps.filter(step => !reportKinds.has(step.kind) && !step.name.startsWith('reported['))

/** The agents a pm-mission test Run launched but the writer of its Mission Updates. */
export const workLaunchesOf = <Launch extends { readonly agent: string }>(launches: readonly Launch[]) =>
  launches.filter(launch => launch.agent !== 'writer')

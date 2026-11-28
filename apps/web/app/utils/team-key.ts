import { TeamKey } from '@kitman/tasks/domain'
import * as Schema from 'effect/Schema'

const isTeamKey = Schema.is(TeamKey)

export const teamKeyProblem = (key: string) =>
  isTeamKey(key) ? undefined : 'Use 2 to 7 letters or digits, starting with a letter.'

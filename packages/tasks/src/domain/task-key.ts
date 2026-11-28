import * as Option from 'effect/Option'
import { TeamKey } from './team-key'

const pattern = /^([A-Z][A-Z0-9]{1,6})-([1-9][0-9]*)$/

/** A Task's key, `TEAMKEY-number`: its Team's key and its number in that Team. */
export const parseTaskKey = (key: string): Option.Option<{ readonly teamKey: TeamKey; readonly number: number }> => {
  const match = pattern.exec(key)

  return match?.[1] === undefined || match[2] === undefined
    ? Option.none()
    : Option.some({ teamKey: TeamKey.make(match[1]), number: Number(match[2]) })
}

export const formatTaskKey = (teamKey: TeamKey, number: number) => `${teamKey}-${number}`

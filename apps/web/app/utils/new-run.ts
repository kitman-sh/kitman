import type { RunStart } from '@kitman/core'

const leadingKey = /^([A-Z][A-Z0-9]{1,9}-[1-9][0-9]*)\b\s*/

/** The person's first Team, else the first listed. */
export const firstTeam = (teams: readonly { readonly id: string; readonly isMember: boolean }[]) =>
  (teams.find(team => team.isMember) ?? teams[0])?.id

export type NewRunStart =
  | { readonly ok: true; readonly start: RunStart }
  | { readonly ok: false; readonly errors: { readonly words?: string; readonly loop?: string } }

/** Only a leading Task key names the Task; any other key is text, and the words file a Task in `teamId`. */
export const newRunStart = (input: {
  readonly workspaceId: string
  readonly words: string
  readonly loop: string
  readonly teamId: string | undefined
}): NewRunStart => {
  const words = input.words.trim()

  const errors = {
    ...(words === '' ? { words: 'Say what the Run should do' } : undefined),
    ...(input.loop === '' ? { loop: 'Choose a Loop to run' } : undefined)
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors }

  const [lead = '', task] = leadingKey.exec(words) ?? []
  const rest = words.slice(lead.length)
  const base = { workspaceId: input.workspaceId, loop: input.loop }

  if (task !== undefined)
    return { ok: true, start: { ...base, task, ...(rest === '' ? undefined : { words: rest, plainWords: true }) } }

  return {
    ok: true,
    start: { ...base, words, plainWords: true, ...(input.teamId === undefined ? undefined : { teamId: input.teamId }) }
  }
}

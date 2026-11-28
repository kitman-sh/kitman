type Person = { readonly id: string; readonly name: string; readonly email: string }

type Loop = { readonly id: string; readonly title: string }

export type AssigneeOption =
  | { readonly kind: 'nobody'; readonly label: string }
  | { readonly kind: 'person'; readonly id: string; readonly label: string }
  | {
      readonly kind: 'loop'
      readonly id: string
      readonly label: string
      readonly hint?: string
      readonly disabled?: boolean
    }
  | { readonly kind: 'stop'; readonly runId: string; readonly label: string }

export type AssigneeGroup = {
  readonly id: 'people' | 'loops'
  readonly label: string
  readonly options: readonly AssigneeOption[]
}

/**
 * The assignee menu: people, then the Loops the Task's Team can run, each matching `query`. Picking a Loop hands
 * the Task to it; while an agent works, the Loops give way to stopping it.
 */
export const assigneeMenu = (input: {
  readonly people: readonly Person[]
  readonly loops: readonly Loop[]
  readonly teamId: string | undefined
  readonly typeLoop: string | undefined
  readonly agent?: { readonly runId: string; readonly loop: Loop } | undefined
  readonly query: string
}): readonly AssigneeGroup[] => {
  const query = input.query.trim().toLowerCase()
  const matches = (...texts: readonly string[]) => texts.some(text => text.toLowerCase().includes(query))

  const people: AssigneeOption[] = [
    ...(query === '' ? [{ kind: 'nobody' as const, label: 'No assignee' }] : []),
    ...input.people
      .filter(person => matches(person.name, person.email))
      .map(person => ({ kind: 'person' as const, id: person.id, label: person.name }))
  ]

  const loops: AssigneeOption[] =
    input.teamId === undefined
      ? []
      : [
          ...(input.agent === undefined
            ? []
            : [{ kind: 'stop' as const, runId: input.agent.runId, label: `Stop ${input.agent.loop.title} agent` }]),
          ...input.loops
            .filter(loop => matches(loop.title, loop.id))
            .toSorted((left, right) => Number(right.id === input.typeLoop) - Number(left.id === input.typeLoop))
            .map(loop => ({
              kind: 'loop' as const,
              id: loop.id,
              label: `${loop.title} agent`,
              ...(loop.id === input.typeLoop ? { hint: 'Type default' } : undefined),
              ...(input.agent === undefined ? undefined : { disabled: true })
            }))
        ]

  return [
    { id: 'people' as const, label: 'People', options: people },
    { id: 'loops' as const, label: 'Loops', options: loops }
  ].filter(group => group.options.length > 0)
}

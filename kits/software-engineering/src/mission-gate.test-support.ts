import type { CreateTasksRequest } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'

type FakeTask = {
  readonly key: string
  readonly taskId: string
  readonly title: string
  state: 'backlog' | 'pickup'
  criteria: readonly string[]
  readonly blockedBy: Set<string>
}

/**
 * Kitman's side of `createTasks` into one Mission with a Promise, as the server keeps its gate: Tasks by ticket key,
 * the Mission's gate, and which Tasks were left for pickup.
 */
export const missionWithPromise = (options: {
  readonly promise: string
  readonly gate?: { readonly criteria: readonly string[] }
}) => {
  const tasks = new Map<string, FakeTask>()
  const requests: (typeof CreateTasksRequest.Type)[] = []
  const promised = `The Mission's Promise holds: ${options.promise}`
  let gate: FakeTask | undefined

  if (options.gate !== undefined) {
    gate = {
      key: 'existing-gate',
      taskId: 'task-existing-gate',
      title: 'Gate: Sign-in',
      state: 'backlog',
      criteria: [...options.gate.criteria, promised],
      blockedBy: new Set()
    }
    tasks.set(gate.key, gate)
  }

  const made = (ticket: {
    readonly key: string
    readonly title: string
    readonly acceptanceCriteria: readonly string[]
  }) => {
    const task: FakeTask = {
      key: ticket.key,
      taskId: `task-${ticket.key}`,
      title: ticket.title,
      state: 'backlog',
      criteria: ticket.acceptanceCriteria,
      blockedBy: new Set()
    }

    tasks.set(ticket.key, task)

    return task
  }

  const createTasks = (request: typeof CreateTasksRequest.Type) =>
    Effect.sync(() => {
      requests.push(request)

      const gateTicket = request.tickets.find(ticket => ticket.key === 'gate')

      const ensures =
        request.releases !== true || request.tickets.some(ticket => ticket.key !== 'gate' && !tasks.has(ticket.key))

      const filing = request.tickets.filter(ticket => ticket.key !== 'gate' || (ensures && gate === undefined))
      const missing = filing.filter(ticket => !tasks.has(ticket.key))

      for (const ticket of missing) made(ticket)

      for (const ticket of filing)
        for (const blocker of ticket.blockedBy) tasks.get(ticket.key)?.blockedBy.add(`task-${blocker}`)

      if (ensures) {
        if (gate === undefined)
          gate =
            gateTicket === undefined
              ? made({ key: 'made-gate', title: 'Gate: Sign-in', acceptanceCriteria: [] })
              : tasks.get('gate')

        if (gate !== undefined) {
          const kept = gate

          for (const criterion of [...(request.afterMerge ?? []), ...(gateTicket?.acceptanceCriteria ?? []), promised])
            if (!kept.criteria.includes(criterion)) kept.criteria = [...kept.criteria, criterion]

          for (const task of tasks.values()) if (task !== kept && task.key !== 'gate') kept.blockedBy.add(task.taskId)
        }
      }

      if (request.builds !== true)
        for (const ticket of filing) {
          const task = tasks.get(ticket.key)
          const held = ticket.hold === true || task === gate

          if (task !== undefined && !held && (request.releases === true || missing.includes(ticket)))
            task.state = 'pickup'
        }

      return {
        tasks: request.tickets.flatMap(ticket => {
          const task = tasks.get(ticket.key)

          return task === undefined ? [] : [{ key: ticket.key, taskId: task.taskId }]
        })
      }
    })

  return {
    requests,
    tasks,
    gate: () => gate,
    /** The Mission's gate Tasks: one at most. */
    gates: () => [...tasks.values()].filter(task => ['gate', 'made-gate', 'existing-gate'].includes(task.key)),
    activities: { createTasks: { run: createTasks } }
  }
}

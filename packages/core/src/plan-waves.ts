type Ticket = {
  readonly key: string
  readonly blockedBy: readonly string[]
  readonly repoBindingId?: string | null | undefined
}

const byRepoBinding = (left: Ticket, right: Ticket) =>
  (left.repoBindingId ?? '').localeCompare(right.repoBindingId ?? '')

/** The tickets in waves, each after its last blocker's and grouped by RepoBinding, and the keys left in a cycle. */
export const ticketWaves = <T extends Ticket>(tickets: readonly T[]) => {
  const placed = new Set<string>()
  const waves: T[][] = []
  let left = tickets

  while (left.length > 0) {
    const ready = left.filter(ticket => ticket.blockedBy.every(blocker => placed.has(blocker)))

    if (ready.length === 0) break

    for (const ticket of ready) placed.add(ticket.key)
    waves.push(ready.toSorted(byRepoBinding))
    left = left.filter(ticket => !placed.has(ticket.key))
  }

  return { waves, blocked: left.map(ticket => ticket.key) }
}

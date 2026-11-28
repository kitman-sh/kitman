import type { WorkspaceSetup } from '@kitman/core'

const steps = [
  { id: 'connect', label: 'Connect a forge', done: (setup: WorkspaceSetup) => setup.forgeConnected },
  {
    id: 'repositories',
    label: 'Choose repositories',
    done: (setup: WorkspaceSetup) => setup.firstRepoBinding !== null
  },
  { id: 'machine', label: 'Pair your machine', done: (setup: WorkspaceSetup) => setup.machine.ready },
  { id: 'invite', label: 'Invite your team', done: (setup: WorkspaceSetup) => setup.secondMember },
  { id: 'handOff', label: 'Hand off your first Task', done: (setup: WorkspaceSetup) => setup.taskRun }
] as const

export type SetupStepId = (typeof steps)[number]['id']

/** The onboarding flow at `requested`, or at the first step not done; Skip and Continue go to the next one not done. */
export function onboardingView(setup: WorkspaceSetup, requested?: string) {
  const listed = steps.map(({ id, label, done }) => ({ id, label, done: done(setup) }))

  const index = Math.max(
    0,
    listed.findIndex(step => (requested === undefined ? !step.done : step.id === requested))
  )

  return {
    steps: listed.map((step, position) => ({ ...step, skipped: !step.done && position < index })),
    step: listed[index]?.id ?? 'connect',
    previous: listed[index - 1]?.id,
    next: listed.find((step, position) => position > index && !step.done)?.id,
    complete: listed.every(step => step.done)
  }
}

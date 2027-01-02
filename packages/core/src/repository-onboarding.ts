import type { RepositoryFrontend } from './repo-binding'

export type OnboardingTaskOptions = {
  /** Whether the repository is missing checks. Defaults to true when omitted. */
  readonly checksMissing?: boolean
  /** Whether to offer adding a Surface for detected frontends. */
  readonly offerSurface?: boolean
  /** Frontends detected in the repository tree. */
  readonly frontends?: readonly RepositoryFrontend[]
}

const formatFrontends = (frontends: readonly RepositoryFrontend[]) =>
  frontends.map(frontend => `${frontend.directory === '' ? '.' : frontend.directory} (${frontend.kind})`).join(', ')

/**
 * The Task Kitman offers to file when a bound repository resolves no checks (ADR-0112, decision 10) or has a frontend
 * without a declared Surface (ADR-0143, decision 5). Build delivers it with the software-engineering Kit's
 * `onboard-repository` skill.
 */
export const onboardingTask = (
  repository: { readonly owner: string; readonly name: string },
  options?: OnboardingTaskOptions
) => {
  const named = `${repository.owner}/${repository.name}`
  const checksMissing = options?.checksMissing ?? true
  const offerSurface = options?.offerSurface === true
  const frontends = options?.frontends ?? []

  const promise =
    checksMissing && offerSurface
      ? `Kitman runs ${named}'s checks and can look at its frontend Surface once you choose to add one.`
      : offerSurface
        ? `Kitman can look at ${named}'s frontend Surface once you choose to add one.`
        : `Kitman runs ${named}'s checks, so agents' changes to it are gated on them.`

  const contextLines: string[] = []

  if (checksMissing)
    contextLines.push(
      `Kitman resolves no checks for ${named}: it has no kitman.config.ts and its task runner declares none of the conventional tasks lint, typecheck, type-check, test or check.`
    )

  if (offerSurface) {
    const listed = frontends.length > 0 ? `: ${formatFrontends(frontends)}` : ''
    contextLines.push(
      `Kitman found frontend app(s) in ${named} with no Surface declared in its Repository Profile${listed}. Ask the person with a Question whether to add a Surface before writing one.`
    )
  }

  const acceptanceCriteria = [
    ...(checksMissing
      ? [
          "The repository's checks are conventional tasks in its task runner, or in a mise.toml where it has none",
          'kitman.config.ts is written only for what the tasks cannot say',
          'kitman verify run passes every check the repository resolves'
        ]
      : []),
    ...(offerSurface
      ? [
          'Ask the person with a Question whether to add a Surface (recommended), naming the published capture packages and "Something else"',
          "On yes, declare a surfaces entry in kitman.config.ts with paths for the app's directory, a ready hook and the chosen capture package, and pass kitman surface run <name> -- true",
          'On no, write no surface and say in the Output that the person declined, so that a Workspace owner or admin can stop the offer'
        ]
      : [])
  ]

  return {
    title: `Make ${named} ready for agents`,
    promise,
    description: [
      ...contextLines,
      ...(contextLines.length > 0 ? [''] : []),
      "Build this with the software-engineering Kit's onboard-repository skill: load it with skills({ name: 'onboard-repository' }) before changing anything."
    ].join('\n'),
    acceptanceCriteria,
    outOfScope: ["Changing the repository's code beyond what its checks need to pass"]
  }
}

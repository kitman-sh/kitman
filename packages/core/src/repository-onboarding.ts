/**
 * The Task Kitman offers to file when a bound repository resolves no checks: no `kitman.config.ts` and no conventional
 * tasks (ADR-0112, decision 10). Build delivers it with the software-engineering Kit's `onboard-repository` skill.
 */
export const onboardingTask = (repository: { readonly owner: string; readonly name: string }) => {
  const named = `${repository.owner}/${repository.name}`

  return {
    title: `Make ${named} ready for agents`,
    promise: `Kitman runs ${named}'s checks, so agents' changes to it are gated on them.`,
    description: [
      `Kitman resolves no checks for ${named}: it has no kitman.config.ts and its task runner declares none of the conventional tasks lint, typecheck, type-check, test or check.`,
      '',
      "Build this with the software-engineering Kit's onboard-repository skill: load it with skills({ name: 'onboard-repository' }) before changing anything."
    ].join('\n'),
    acceptanceCriteria: [
      "The repository's checks are conventional tasks in its task runner, or in a mise.toml where it has none",
      'kitman.config.ts is written only for what the tasks cannot say',
      'kitman verify run passes every check the repository resolves'
    ],
    outOfScope: ["Changing the repository's code beyond what its checks need to pass"]
  }
}

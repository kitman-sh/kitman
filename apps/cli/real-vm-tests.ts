/** The test files that start real VMs, from this workspace. Only `bun run test:environments` and CI run them. */
export const realVmTests = 'src/environments-*.test.ts'

/** What asks Vitest for them. They take minutes and load a machine with KVM, so an ordinary run leaves them out. */
export const realVmTestsAsked = { KITMAN_TEST_ENVIRONMENTS: 'required' } as const

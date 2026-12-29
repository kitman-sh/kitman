/** The test files that start real VMs, from this workspace. `bun run test:environments` runs them, as CI does. */
export const realVmTests = 'src/environments-*.test.ts'

/** What asks Vitest for them. They take minutes and load a machine with KVM, so an ordinary run leaves them out. */
export const realVmTestsAsked = { KITMAN_TEST_ENVIRONMENTS: 'required' } as const

/** The workspaces scripts/test.ts runs under bun test rather than Vitest (docs/adr/0117). */
export const bunTestWorkspaces = [
  'apps/api',
  'packages/context',
  'packages/core',
  'packages/live',
  'packages/oversight',
  'packages/sdk',
  'packages/tasks'
] as const

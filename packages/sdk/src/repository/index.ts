import type { RepositoryConfig } from './schema'

export type {
  RepositoryCheck,
  RepositoryCommand,
  RepositoryCommandsConfig,
  RepositoryConfig,
  RepositoryProfile,
  RepositoryStartCommand
} from './schema'

export { reservedCommandNames } from './schema'

/** Describes a repository to Kitman, as the default export of its `kitman.config.ts`. */
export const defineRepository = (config: RepositoryConfig): RepositoryConfig => config

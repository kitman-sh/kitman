import type { RepositoryConfigFile } from './schema'

export type {
  RepositoryCheck,
  RepositoryCommand,
  RepositoryConfigFile,
  RepositoryProfile,
  RepositorySurface
} from './schema'

export { reservedCommandNames } from './schema'

/** Describes a repository to Kitman, as the default export of its `kitman.config.ts`. */
export const defineRepository = (config: RepositoryConfigFile): RepositoryConfigFile => config

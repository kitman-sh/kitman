import type { RepositoryConfig } from './schema'

export type {
  RepositoryAccess,
  RepositoryBuildCommand,
  RepositoryBuildPlatform,
  RepositoryCheck,
  RepositoryCommand,
  RepositoryDeployCommand,
  RepositoryCommandsConfig,
  RepositoryConfig,
  RepositoryImageBuild,
  RepositoryPlatform,
  RepositoryProfile,
  RepositorySandbox,
  RepositorySurface
} from './schema'

export { reservedCommandNames } from './schema'

/** Describes a repository to Kitman, as the default export of its `kitman.config.ts`. */
export const defineRepository = (config: RepositoryConfig): RepositoryConfig => config

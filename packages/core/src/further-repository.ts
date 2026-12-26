import * as Schema from 'effect/Schema'
import { RepoBindingProvider } from './repo-binding'

const segment = '[A-Za-z0-9_.-]*[A-Za-z0-9_-][A-Za-z0-9_.-]*'

/** A repository as `owner/name`, with its GitLab subgroups, or with its forge's host before that. */
export const FurtherRepositoryName = Schema.String.check(
  Schema.isMaxLength(500),
  Schema.isPattern(new RegExp(`^${segment}(?::[0-9]{1,5})?(?:/${segment})+(?<!\\.git)$`, 'u'))
)

export const furtherRepositoryNameRefused =
  'Expected owner/name, or host/owner/name to tell two forges apart, without https:// or .git'

/** One further repository a Repository Command may `read`, or also `push` to, as a `kitman.config.ts` lists it. */
export const FurtherRepository = Schema.Struct({
  repository: FurtherRepositoryName,
  access: Schema.Literals(['read', 'push']),
  /** The one Repository Command that gets it. */
  command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))
})

export type FurtherRepository = (typeof FurtherRepository)['Type']

export const furtherRepositoriesMax = 50

export const FurtherRepositories = Schema.Array(FurtherRepository).check(Schema.isMaxLength(furtherRepositoriesMax))

/** A further repository Kitman found among the Workspace's, and where git reaches it. */
export const HeldRepository = Schema.Struct({
  repository: FurtherRepositoryName,
  access: FurtherRepository.fields.access,
  provider: RepoBindingProvider,
  host: Schema.String,
  owner: Schema.String,
  name: Schema.String
})

export type HeldRepository = (typeof HeldRepository)['Type']

/** A further repository the command of a held verification may use, as Kitman keeps it. */
export type CommandRepository = Pick<HeldRepository, 'repository' | 'access'> & { readonly repoBindingId: string }

import type { DeployFile } from '@kitman/core'
import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import type { ChangeRequestRepository } from './program-run/forge-effects'

/** Reads a Deploy Target's deploy files from the repository's forge; the API provides it with the repository's Connection. */
export class DeployFileReader extends Context.Service<
  DeployFileReader,
  {
    /** Each file with its git hash at the commit; one whose hash cannot be read says why. */
    readonly at: (
      repository: ChangeRequestRepository,
      commit: { readonly revision: string; readonly pathPrefix?: string }
    ) => Effect.Effect<readonly DeployFile[], Error>
  }
>()('DeployFileReader') {}

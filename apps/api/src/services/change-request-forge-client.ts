import type { changeRequests, integrations } from '@kitman/db'
import * as Effect from 'effect/Effect'
import { ForgeClient } from '../forge-gateway/client'
import { forgeProvider } from '../forge-gateway/provider'
import { mergeOf } from '../forge-gateway/refresh'
import { BadRequestError } from '../http-error'
import { integrationSettings } from './delivery-operation.service'
import { forgeConnectionSettings, type ForgeConnectionService } from './forge-connection.service'
import { forgeFetch } from './forge-http'

type ChangeRequestRepository = Pick<
  typeof changeRequests.$inferSelect,
  'host' | 'owner' | 'repositoryName' | 'providerRepositoryId'
>

/** A forge client for a ChangeRequest's repository, through a connection of its forge. */
export const changeRequestForgeClient = (
  forgeConnections: Pick<ForgeConnectionService['Service'], 'access'>,
  connection: typeof integrations.$inferSelect,
  forge: 'github' | 'gitlab',
  repository: ChangeRequestRepository
) =>
  Effect.gen(function* () {
    const access = yield* forgeConnections.access(connection)

    const provider = forgeProvider(
      {
        forge,
        host: repository.host,
        token: access.token,
        installation: integrationSettings(connection).authKind === 'github_app'
      },
      yield* forgeFetch(forge, forgeConnectionSettings(connection).tls)
    )

    return new ForgeClient(provider, {
      owner: repository.owner,
      name: repository.repositoryName,
      id: repository.providerRepositoryId
    })
  })

/** Asks the forge what a merged ChangeRequest merged as and when, each left out where it does not say. */
export const askMerge = (client: ForgeClient, externalId: string, providerName: string) =>
  client.changeRequest(externalId).pipe(
    Effect.timeoutOrElse({
      duration: '10 seconds',
      orElse: () => Effect.fail(new BadRequestError(`${providerName} lookup timed out after 10 seconds`))
    }),
    Effect.map(record => (record === null ? {} : mergeOf(record)))
  )

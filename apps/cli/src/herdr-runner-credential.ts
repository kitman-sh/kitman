import type { KitmanFetch } from '@kitman-sh/sdk/effect'
import {
  RunnerExecutionBackendKinds,
  RunnerSettingNames,
  type Runner,
  type RunnerCredentialProvisionInput
} from '@kitman/core'
import { hmacSha256 } from '@kitman/core/crypto'
import { decodeJsonString, encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import {
  createAgentAuthBearerToken,
  createAgentAuthSignedFetch,
  type AgentAuthClientCredential
} from '@kitman/mcp/agent-auth'
import {
  agentCredentialForApi,
  isStoredAgentCredential,
  readAuthStore,
  storeAgentCredential,
  type StoredAgentCredential
} from './auth'
import { RunnerHeaders } from '@kitman/live/rpc/runner'
import { createSdkClient } from './client'
import { CliError } from './errors'
import { generateAgentKeyPair } from './mcp-auth'

export function herdrRunnerCredentialName(runnerId: string) {
  return `herdr-runner:${runnerId}`
}

export function storedHerdrRunnerCredential(apiUrl: string, runnerId: string) {
  return Effect.map(readAuthStore(), auth => agentCredentialForApi(auth, apiUrl, herdrRunnerCredentialName(runnerId)))
}

/** A Runner credential with the API and Runner it is for, in one file a container or every replica mounts. */
export type RunnerCredentialFile = StoredAgentCredential & { readonly apiUrl: string; readonly runnerId: string }

export function writeRunnerCredentialFile(path: string, file: RunnerCredentialFile) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    yield* fs.makeDirectory((yield* Path.Path).dirname(path), { recursive: true, mode: 0o700 })
    yield* fs.writeFileString(path, `${encodeJsonStringSync(file)}\n`, { mode: 0o600 })
    yield* fs.chmod(path, 0o600)
  })
}

export function readRunnerCredentialFile(path: string) {
  return Effect.gen(function* () {
    const text = yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.readFileString(path))
    const file = yield* decodeJsonString(text)

    if (
      !RuntimeType.isJsonObject(file) ||
      !isStoredAgentCredential(file) ||
      !RuntimeType.isString(file.apiUrl) ||
      !RuntimeType.isString(file.runnerId) ||
      file.hostId === undefined
    )
      return yield* new CliError({ message: `${path} holds no Runner credential; pair again with --credential-file` })

    return { apiUrl: file.apiUrl, runnerId: file.runnerId, credential: file }
  })
}

/** The key a Runner signs its notes in an Environment with: the same after a restart, and telling nothing of the credential. */
export function runnerNoteKey({ privateKeyJwk }: StoredAgentCredential) {
  return hmacSha256(encodeJsonStringSync(privateKeyJwk), 'kitman-environment-notes.v1', 'base64url')
}

/** Whether the server accepts this machine's stored credential for Runner `runnerId`, asked with its first heartbeat. */
export function herdrRunnerCredentialCheck(apiUrl: string, runnerId: string) {
  return Effect.gen(function* () {
    const credential = yield* storedHerdrRunnerCredential(apiUrl, runnerId)

    if (credential === undefined) return 'missing' as const
    const { client } = yield* createHerdrRunnerClient({ apiUrl, runnerId, credential })

    return yield* client.heartbeatRunner(runnerId, {}).pipe(
      Effect.as('accepted' as const),
      Effect.catchIf(
        error => error.status === 401 || error.status === 403,
        () => Effect.succeed('refused' as const)
      )
    )
  })
}

/**
 * Provisions a new key pair for `runner` and stores it under the identity the server answers with: a Runner that held
 * another key is re-keyed onto a fresh identity.
 */
export function provisionHerdrRunnerCredential(input: {
  readonly apiUrl: string
  readonly accessToken: string
  readonly runner: Runner
  readonly fetch?: KitmanFetch
  readonly authPath?: string
}) {
  return Effect.gen(function* () {
    const keyPair = yield* generateAgentKeyPair

    const client = yield* createSdkClient({
      apiUrl: input.apiUrl,
      session: { accessToken: input.accessToken },
      ...(input.fetch === undefined ? undefined : { fetch: input.fetch })
    })

    const provisioned = yield* client
      .provisionRunnerCredential(input.runner.id, {
        // SAFETY: generateAgentKeyPair returns an Ed25519 public JWK.
        publicKey: keyPair.publicKeyJwk as RunnerCredentialProvisionInput['publicKey']
      })
      .pipe(Effect.mapError(() => new CliError({ message: 'herdr_runner_credential_unavailable' })))

    if (provisioned.credentialHostId === undefined)
      return yield* new CliError({ message: 'herdr_runner_credential_unavailable' })

    const credential: StoredAgentCredential = {
      agentId: provisioned.agentIdentityId,
      hostId: provisioned.credentialHostId,
      privateKeyJwk: keyPair.privateKeyJwk,
      publicKeyJwk: keyPair.publicKeyJwk
    }

    yield* storeAgentCredential(input.apiUrl, herdrRunnerCredentialName(input.runner.id), credential, input.authPath)

    return credential
  })
}

export function createHerdrRunnerClient(input: {
  readonly apiUrl: string
  readonly runnerId: string
  readonly credential: StoredAgentCredential
  readonly fetch?: KitmanFetch
}) {
  return Effect.gen(function* () {
    const credential: AgentAuthClientCredential = input.credential

    const signedFetch = createAgentAuthSignedFetch({
      apiUrl: input.apiUrl,
      credential,
      fetch: input.fetch ?? (yield* FetchHttpClient.Fetch)
    })

    const runnerFetch: KitmanFetch = (requestInput, init) => {
      const request = new Request(requestInput, init)
      request.headers.set(RunnerHeaders.runnerId, input.runnerId)
      request.headers.set(RunnerHeaders.sandboxes, RunnerExecutionBackendKinds.join(','))
      request.headers.set(RunnerHeaders.settings, RunnerSettingNames.join(','))

      return signedFetch(request)
    }

    const client = yield* createSdkClient({
      apiUrl: input.apiUrl,
      fetch: runnerFetch,
      session: { accessToken: 'runner-agent-auth' }
    })

    /** A fresh AgentCredential token for each Runner RPC call, for the API origin: Agent Auth refuses a path audience. */
    const rpcBearer = createAgentAuthBearerToken({
      credential,
      audience: new URL(input.apiUrl).origin,
      capabilities: ['kitman_api']
    })

    return { client, rpcBearer }
  })
}

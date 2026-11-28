import { hmacSha256, timingSafeEqualText } from '@kitman/core/crypto'
import { wallClockMillis } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import { github, gitlab, type ForgeEvent, type ForgeProvider, type WebhookDelivery } from 'forges'
import { ForbiddenError } from '../http-error'
import { forgeLabel } from './errors'
import { forgeApiBase, type KitmanForge } from './provider'

const GitLabStandardWebhookToleranceSeconds = 5 * 60

/** The delivery headers a forge signs or names its event with. */
export interface DeliveryHeaders {
  readonly eventName?: string
  readonly deliveryId?: string
  readonly signatureSha256?: string
  readonly gitlabSecretToken?: string
  readonly gitlabWebhookId?: string
  readonly gitlabWebhookTimestamp?: string
  readonly gitlabWebhookSignature?: string
  /** Every header as the forge sent it, for a forge whose deliveries `forges` alone reads. */
  readonly native?: Readonly<Record<string, string>>
}

/** A GitHub HMAC secret or GitLab `X-Gitlab-Token`, or a GitLab Standard Webhooks signing token. */
export type WebhookSecret =
  | { readonly kind: 'shared'; readonly value: string }
  | { readonly kind: 'gitlab_signing'; readonly value: string }

/** What `forges` reads a delivery as concerning, for routing to cross-check. */
export interface DeliverySubject {
  readonly owner: string
  readonly name: string
  readonly threadKind?: string
  readonly number?: string
}

function verifyGitlabSigningToken(secret: string, headers: DeliveryHeaders, body: Uint8Array) {
  const { gitlabWebhookId: webhookId, gitlabWebhookTimestamp: timestamp, gitlabWebhookSignature: signature } = headers

  if (webhookId === undefined || timestamp === undefined || signature === undefined)
    throw new ForbiddenError('GitLab webhook signature headers are required')
  const timestampSeconds = Number(timestamp)

  if (
    !Number.isFinite(timestampSeconds) ||
    Math.abs(wallClockMillis() / 1000 - timestampSeconds) > GitLabStandardWebhookToleranceSeconds
  ) {
    throw new ForbiddenError('GitLab webhook timestamp is invalid')
  }

  const key = Buffer.from(secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret, 'base64')
  const expected = `v1,${hmacSha256(key, [`${webhookId}.${timestamp}.`, body], 'base64')}`
  const received = signature.split(' ').filter(item => item.length > 0)

  if (!received.some(item => timingSafeEqualText(expected, item)))
    throw new ForbiddenError('GitLab webhook signature is invalid')
}

function delivery(forge: KitmanForge, headers: DeliveryHeaders, body: Uint8Array, secret: string): WebhookDelivery {
  const native: Record<string, string | undefined> =
    forge === 'github'
      ? {
          'x-github-event': headers.eventName,
          'x-github-delivery': headers.deliveryId,
          'x-hub-signature-256': headers.signatureSha256
        }
      : { 'x-gitlab-event': headers.eventName, 'x-gitlab-token': headers.gitlabSecretToken }

  return {
    headers: Object.fromEntries(Object.entries(native).filter((entry): entry is [string, string] => !!entry[1])),
    body,
    secret
  }
}

/** Refuses a delivery whose signature or token does not verify against `secret`. */
export function verifyDelivery(forge: KitmanForge, headers: DeliveryHeaders, body: Uint8Array, secret: WebhookSecret) {
  return ingestDelivery(forge, 'localhost', headers, body, secret).pipe(Effect.asVoid)
}

/** Verifies a delivery, then reads the repository and ChangeRequest it concerns through `forges`. */
export function ingestDelivery(
  forge: KitmanForge,
  host: string,
  headers: DeliveryHeaders,
  body: Uint8Array,
  secret: WebhookSecret
): Effect.Effect<DeliverySubject[], ForbiddenError> {
  return Effect.gen(function* () {
    const label = forgeLabel(forge)
    const provider = (forge === 'github' ? github : gitlab)({ baseUrl: forgeApiBase(forge, host) })

    if (secret.kind === 'gitlab_signing') {
      yield* Effect.try({
        try: () => verifyGitlabSigningToken(secret.value, headers, body),
        catch: error =>
          error instanceof ForbiddenError ? error : new ForbiddenError('GitLab webhook signature is invalid')
      })
    }

    // `forges` checks only X-Gitlab-Token, so a delivery verified by its signature carries the signing secret as one.
    const verified =
      secret.kind === 'gitlab_signing'
        ? delivery(forge, { ...headers, gitlabSecretToken: secret.value }, body, secret.value)
        : delivery(forge, headers, body, secret.value)

    const presented = forge === 'github' ? headers.signatureSha256 : headers.gitlabSecretToken
    const credential = forge === 'github' ? 'signature' : 'secret token'

    if (secret.kind === 'shared' && presented === undefined)
      return yield* new ForbiddenError(`${label} webhook ${credential} is required`)

    if (!(yield* Effect.promise(() => provider.webhooks.verify(verified))))
      return yield* new ForbiddenError(`${label} webhook ${credential} is invalid`)

    const events: ForgeEvent[] = yield* Effect.tryPromise({
      try: () => provider.webhooks.ingest(verified),
      catch: () => new ForbiddenError(`${label} webhook delivery could not be read`)
    })

    return events.flatMap(event =>
      event.repo === undefined
        ? []
        : [
            {
              owner: event.repo.owner,
              name: event.repo.name,
              ...(event.thread === undefined
                ? undefined
                : {
                    threadKind: event.thread.kind,
                    ...(event.thread.number === undefined ? undefined : { number: event.thread.number })
                  })
            }
          ]
    )
  })
}

/** Whether `forges` read the delivery as concerning this repository and, where it names one, this ChangeRequest. */
export function concerns(
  subjects: readonly DeliverySubject[],
  expected: { readonly owner: string; readonly name: string; readonly number: string }
) {
  return subjects.some(
    subject =>
      subject.owner.toLowerCase() === expected.owner.toLowerCase() &&
      subject.name.toLowerCase() === expected.name.toLowerCase() &&
      (subject.threadKind === undefined ||
        (subject.threadKind === 'pull_request' && subject.number === expected.number))
  )
}

/** The events `forges` reads a delivery as, once its signature verifies against `secret`. */
export function forgeDeliveryEvents(
  provider: ForgeProvider,
  headers: Readonly<Record<string, string>>,
  body: Uint8Array,
  secret: string
): Effect.Effect<ForgeEvent[], ForbiddenError> {
  return Effect.gen(function* () {
    const label = forgeLabel(provider.forge)
    const delivery: WebhookDelivery = { headers: { ...headers }, body, secret }

    const verified = yield* Effect.tryPromise({
      try: () => provider.webhooks.verify(delivery),
      catch: () => new ForbiddenError(`${label} webhook signature is invalid`)
    })

    if (!verified) return yield* new ForbiddenError(`${label} webhook signature is invalid`)

    return yield* Effect.tryPromise({
      try: () => provider.webhooks.ingest(delivery),
      catch: () => new ForbiddenError(`${label} webhook delivery could not be read`)
    })
  })
}

import { GitHubDeliveryError, GitLabDeliveryError } from '@kitman/core'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import { ApplicationError } from './errors'

export class ForgeProviderError extends Data.TaggedError('ForgeProviderError')<{
  readonly code: string
  readonly message: string
}> {
  constructor(code: string, message: string) {
    super({ code, message: `${code}: ${message}` })
  }
}

/** The forge rejected a write because its target moved or conflicts. */
export class ForgeConflictError extends ForgeProviderError {
  constructor(forge: string, operation: string) {
    super('MERGE_CONFLICT', `${forge} rejected ${operation} because the provider target is stale or conflicted`)
  }
}

/** A write crossed the request boundary but its response was lost; the effect must be looked up. */
export class ForgeLostResponseError extends ForgeProviderError {
  constructor(forge: string, operation: string) {
    super('EXTERNAL_EFFECT_UNKNOWN', `${forge} ${operation} response was lost after the request boundary`)
  }
}

export type ForgeDeliveryError = ForgeProviderError | GitHubDeliveryError | GitLabDeliveryError | ApplicationError

/** Validation helpers throw domain errors; forge operations surface them as typed failures. */
export const forgeFailures = Effect.catchDefect(defect =>
  defect instanceof ForgeProviderError ||
  defect instanceof GitHubDeliveryError ||
  defect instanceof GitLabDeliveryError ||
  defect instanceof ApplicationError
    ? Effect.fail(defect)
    : Effect.die(defect)
)

export interface ProtectedBranchSnapshot {
  readonly repositoryId: string
  readonly host: string
  readonly branch: string
  readonly protected: boolean
  readonly pushAccessKnown: boolean
  readonly mergeAccessKnown: boolean
  readonly requiredChecksKnown: boolean
  readonly requiredReviewsKnown: boolean
  readonly requiredCheckContexts?: readonly string[]
  readonly requiredApprovingReviewCount?: number
}

export interface RulesetSnapshot {
  readonly id: string
  readonly name: string
  readonly target: string
  readonly enforcement: string
  readonly branchPatterns: readonly string[]
  readonly requiredChecks: readonly string[]
  readonly requiredApprovingReviewCount?: number
}

export interface RulesetEvidence {
  readonly repositoryId: string
  readonly host: string
  readonly branch: string
  readonly readComplete: boolean
  readonly rulesets: readonly RulesetSnapshot[]
}

export type RunChangeRequestInput = {
  readonly sourceBranch: string
  readonly targetBranch: string
  readonly title: string
  readonly body: string
  readonly effectMarker: string
}

export type RunChangeRequest = { readonly number: string; readonly url: string }

export type RunRelease = { readonly tag: string; readonly revision: string; readonly url: string }

import { DecisionRules, KitOutdated } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { ApplicationError, StorageQuotaExceeded } from '@kitman/application'
import { surfaceAddressRefused, SurfaceRefusals } from '@kitman/core'
import {
  TaskBatchFailed,
  type VisionChanged,
  type VisionNotFound,
  type CatalogMeasureRecorded,
  type CatalogMeasureFixed,
  type MeasureNotCatalog,
  type MeasureScheduleInvalid,
  type MeasureUnitMissing,
  type MeasureNameTaken,
  type MeasureNotFound,
  type MeasuresNotAllowed,
  type MeasureValueInFuture,
  type VisionOwnerNotAllowed,
  type LastMember,
  type PeopleOnly,
  type DraftNotFound,
  type NoDraftRecipient,
  type AutoPostNotAllowed,
  type DeliveryGrantNotAllowed,
  type InvalidDeliveryGrant,
  type MissionChanged,
  type InvalidPlannedVersion,
  type PlannedVersionNotAllowed,
  type GateTaskNotAllowed,
  type GateTaskNotInMission,
  type GateInProgress,
  type GateUnreadable,
  type GateAdoptionRefused,
  type GateCycle,
  type MissionHasNoPromise,
  type TeamCannotHoldGate,
  type MissionNotDone,
  type MissionNotActive,
  type LeadTransferNotAllowed,
  type TargetDateMoveRefused,
  type VisionDeleteNotAllowed,
  type MissionLinkNotAllowed,
  type MissionHasOwnPm,
  type PmAlreadyOn,
  type PmMissionInVision,
  type PmNotAllowed,
  type PmNotOn,
  type PmSubjectClosed,
  type LabelNameTaken,
  type RelationError,
  type SavedViewNotFound,
  type TaskError,
  type TaskNotFound,
  type TaskRelationNotFound,
  type TaskScopeMissing,
  type TaskTemplateNotFound,
  type TaskTypeIsDefault,
  type TaskTypeNameTaken,
  type TaskTypeReplacementInvalid,
  type TeamError,
  type TriageRuleInvalid,
  type TriageRuleNotFound
} from '@kitman/tasks/domain'
import * as Schema from 'effect/Schema'
import { ValidationError } from 'elysia'
import { isHttpError, OperationalHttpError } from './http-error'

const ApplicationConflictCodes = new Set([
  'marketplace_refused',
  'idempotency_conflict',
  'manual_task_run_active',
  'task_agent_active',
  'change_request_repository_mismatch',
  'task_blocked',
  'GateNotReady',
  'run_resource_version_conflict',
  'run_control_not_allowed',
  'run_step_control_not_allowed',
  'run_step_active_lease',
  'run_step_lease_missing',
  'run_step_lease_conflict',
  'stale_lease',
  'attempt_not_leased',
  'deferred_already_resolved',
  'activity_already_recorded',
  'question_not_open',
  'question_answer_pending',
  'decision_superseded',
  'decision_not_active',
  'decision_already_being_overturned',
  'AnswerSettled',
  'no_pending_answer',
  'drafts_not_accepted',
  'too_many_network_host_questions',
  'question_name_required',
  'run_not_resumable',
  'run_not_recoverable',
  'no_open_conversation',
  'conversation_attached',
  'conversation_lease_stale',
  'run_not_pausable',
  'run_not_running',
  'run_closed',
  'child_run_settled',
  'mission_not_planned',
  'mission_has_no_gate',
  'run_child_not_closable',
  'action_not_offered',
  'kit_deploy_overtaken',
  'kit_plan_conflicts',
  'kit_name_clash',
  'kit_deployed_here',
  'kit_installed_here',
  'deploy_binding_exists',
  'owner_taken',
  'release_plan_changed',
  'run_file_unavailable',
  'cursor_expired',
  'release_repository_moved',
  'feedback_confirm_refused',
  'feedback_confirm_pending',
  'feedback_evidence_private',
  'model_profile_name_taken',
  'model_profile_in_use',
  'classifier_name_taken',
  'classifier_in_use',
  'experiment_not_draft',
  'experiment_invalid_transition',
  'experiment_overlap',
  'experiment_aa_required',
  'proposal_target_stale',
  'relation_suggestion_already_decided'
])

const ApplicationBadRequestCodes = new Set<string>([
  ...DecisionRules,
  'output_invalid',
  'schedule_not_offered',
  'schedule_scope_workspace',
  'schedule_team_required',
  'schedule_repository_required',
  'team_not_in_workspace',
  'repo_binding_not_in_team',
  'repo_binding_not_in_workspace',
  'private_team_link',
  'release_plan_unconfirmed',
  'invalid_cursor',
  'invalid_similar_input',
  'invalid_relation_suggestion',
  'invalid_period',
  'invalid_grouping',
  'invalid_signal',
  'run_file_not_text',
  'run_file_page_too_large',
  'run_file_page_too_complex',
  'invalid_idempotency_key',
  'invalid_step_key',
  'run_step_required',
  'run_step_lease_required',
  'required_loop_step_skipped',
  'answer_not_offered',
  'answer_not_accepted',
  'pm_turn_open',
  'pm_turn_not_open',
  'pm_reason_required',
  'pm_recommendation_required',
  'pm_answer_hand_on_kind',
  'pm_answer_taste_needs_precedent',
  'pm_answer_precedent_not_visible',
  'pm_answer_decision_not_visible',
  'pm_answer_decision_not_active',
  'pm_answer_taste_memory_not_visible',
  'pm_answer_taste_memory_not_taste',
  'pm_answer_taste_memory_not_accepted',
  'pm_answer_guide_repo_not_in_mission',
  'pm_answer_guide_not_declared',
  'pm_answer_mission_not_visible',
  'pm_answer_mission_part_unset',
  'write_back_warrant_required',
  'write_back_not_person_decision',
  'write_back_decision_not_active',
  'write_back_not_visible',
  'write_back_empty',
  'decision_not_pm',
  'no_mission_team',
  'no_task_type',
  'question_contracts_mixed',
  'question_not_pm_interruption',
  'question_not_answered',
  'question_declaration_invalid',
  'question_needs_recommendation',
  'question_split_invalid',
  'needs_decision',
  'not_a_program_question',
  'not_a_program_step',
  'run_requester_missing',
  'launch_input_missing',
  'loop_not_deployed',
  'not_a_program_run',
  'step_refused',
  'no_harness_for_step',
  'gate_not_ready',
  'gate_start_not_allowed',
  'no_pickup_state',
  'no_backlog_state',
  'team_cannot_hold_tickets',
  'task_closed',
  'follow_up_needs_task',
  'follow_up_no_parked_state',
  'follow_up_kind_reserved',
  'follow_up_kind_invalid',
  'follow_up_step_name_invalid',
  'narrow_criteria_mismatch',
  'narrow_takes_all',
  'narrow_not_approved',
  'narrowed_before',
  'mission_without_vision',
  'vision_seen_more_widely',
  'split_not_approved',
  'split_not_eligible',
  'split_criteria_unknown',
  'split_takes_all',
  'split_overlaps',
  'split_no_state',
  'verification_is_command',
  'evidence_missing',
  'evidence_unavailable',
  'alert_invalid',
  'bundle_digest_mismatch',
  'kit_protocol_unsupported',
  'kit_install_refused',
  'kit_needs_newer_kitman',
  'kit_declarations_invalid',
  'kit_bundle_missing',
  'secret_missing',
  'secret_hosts_refused',
  'deploy_not_approved',
  'project_platform_unsupported',
  'registry_refused',
  'registry_unreachable',
  'personal_runner_missing',
  'repo_binding_unreachable',
  'validation_failed',
  'trigger_invalid',
  'invalid_effect_reservation',
  'not_owned',
  'input_default_invalid',
  'when_clause_not_found',
  'when_clause_required',
  'loop_input_invalid',
  'loop_not_startable',
  'loop_capability_missing',
  'when_clause_off',
  ...SurfaceRefusals,
  'SurfaceSecretNotApproved',
  surfaceAddressRefused,
  'question_addressee_refused',
  'deploy_runner_unknown',
  'deploy_runner_out_of_reach',
  'deploy_runner_personal',
  'unknown_harness',
  'unknown_kit_skill',
  'classifier_invalid',
  'classifier_correction_invalid',
  'classifier_missing',
  'classifier_revision_deleted',
  'model_profile_revision_deleted',
  'model_profile_missing',
  'agent_rule_invalid',
  'agent_rule_revision_deleted',
  'agent_rule_reorder_invalid',
  'experiment_invalid',
  'fact_invalid'
])

const ApplicationNotFoundCodes = new Set([
  'not_found',
  'loop_not_published',
  'repo_binding_not_found',
  'run_file_not_found',
  'task_not_found',
  'team_not_found'
])

const OversightStatuses = new Map([
  ['ConstraintSpellingInvalid', 400],
  ['ConstraintNotFound', 400],
  ['NotDeliveryOwner', 403],
  ['RunNotFound', 404],
  ['DriftReportNotFound', 404],
  ['DriftReportNotOpen', 409],
  ['IntentNotAmendable', 409],
  ['IntentChanged', 409],
  ['AdmissionsHeld', 409],
  // A 403 would replay the Step rather than end it.
  ['DeliveryGrantRequired', 400]
])

/** The status of one of Oversight's tagged errors, with its tag as the error code. */
export function oversightError<ErrorType>(error: ErrorType) {
  if (!(error instanceof Error) || !('_tag' in error) || !RuntimeType.isString(error._tag)) return undefined
  const status = OversightStatuses.get(error._tag)

  return status === undefined ? undefined : { status, code: error._tag, message: error.message }
}

function applicationErrorStatus(error: ApplicationError) {
  if (ApplicationNotFoundCodes.has(error.code)) return 404

  if (error.code === 'journal_entry_too_large' || error.code === 'payload_too_large') return 413

  if (
    error.code === 'forbidden' ||
    error.code === 'capability_denied' ||
    error.code === 'not_the_pm' ||
    error.code === 'not_pending_answer_owner' ||
    error.code === 'question_rating_not_addressee' ||
    error.code === 'question_responder_refused' ||
    error.code === 'HumanOnly'
  )
    return 403

  if (
    error.code === 'run_control_unavailable' ||
    error.code === 'asset_storage_unavailable' ||
    error.code === 'npm_unreachable' ||
    error.code === 'feedback_sending_off' ||
    error.code === 'effect_unconfirmed'
  )
    return 503

  if (ApplicationConflictCodes.has(error.code)) return 409

  if (ApplicationBadRequestCodes.has(error.code)) return 400

  return 500
}

/** Task management's domain errors by `_tag`: for people only 403, not found 404, conflict 409, invariant or validation 422. */
const domainErrorStatuses: Record<
  (
    | TeamError
    | TaskError
    | TaskNotFound
    | LabelNameTaken
    | MissionChanged
    | InvalidPlannedVersion
    | PlannedVersionNotAllowed
    | GateTaskNotAllowed
    | GateTaskNotInMission
    | GateInProgress
    | GateUnreadable
    | GateAdoptionRefused
    | GateCycle
    | MissionHasNoPromise
    | TeamCannotHoldGate
    | MissionNotDone
    | MissionNotActive
    | LeadTransferNotAllowed
    | TargetDateMoveRefused
    | VisionDeleteNotAllowed
    | MissionLinkNotAllowed
    | MissionHasOwnPm
    | PmAlreadyOn
    | PmMissionInVision
    | PmNotAllowed
    | PmNotOn
    | PmSubjectClosed
    | VisionNotFound
    | VisionChanged
    | MeasureNotFound
    | MeasureNameTaken
    | MeasuresNotAllowed
    | VisionOwnerNotAllowed
    | CatalogMeasureRecorded
    | CatalogMeasureFixed
    | MeasureNotCatalog
    | MeasureScheduleInvalid
    | MeasureUnitMissing
    | MeasureValueInFuture
    | PeopleOnly
    | LastMember
    | DraftNotFound
    | NoDraftRecipient
    | AutoPostNotAllowed
    | DeliveryGrantNotAllowed
    | InvalidDeliveryGrant
    | TaskTypeNameTaken
    | TaskTypeReplacementInvalid
    | TaskTypeIsDefault
    | RelationError
    | TaskRelationNotFound
    | TaskScopeMissing
    | SavedViewNotFound
    | TaskTemplateNotFound
    | TriageRuleNotFound
    | TriageRuleInvalid
  )['_tag'],
  400 | 403 | 404 | 409 | 422
> = {
  InvalidDeliveryGrant: 400,
  PeopleOnly: 403,
  MeasuresNotAllowed: 403,
  VisionOwnerNotAllowed: 403,
  MeasureNotFound: 404,
  MeasureNameTaken: 409,
  CatalogMeasureRecorded: 422,
  CatalogMeasureFixed: 422,
  MeasureNotCatalog: 422,
  MeasureScheduleInvalid: 422,
  MeasureUnitMissing: 422,
  MeasureValueInFuture: 422,
  PlannedVersionNotAllowed: 403,
  GateTaskNotAllowed: 403,
  GateStartNotAllowed: 403,
  GateUnreadable: 403,
  LeadTransferNotAllowed: 403,
  VisionDeleteNotAllowed: 403,
  MissionLinkNotAllowed: 403,
  PmNotAllowed: 403,
  NotTeamMember: 403,
  TeamNotFound: 404,
  TaskNotFound: 404,
  RepositoryNotFound: 404,
  LabelNotFound: 404,
  ProjectNotFound: 404,
  DraftNotFound: 404,
  NoDraftRecipient: 409,
  AutoPostNotAllowed: 403,
  DeliveryGrantNotAllowed: 403,
  VisionNotFound: 404,
  TaskTypeNotFound: 404,
  TaskRelationNotFound: 404,
  SavedViewNotFound: 404,
  TaskTemplateNotFound: 404,
  TriageRuleNotFound: 404,
  TeamKeyTaken: 409,
  LastTeamMember: 409,
  LastMember: 409,
  TaskChanged: 409,
  LabelNameTaken: 409,
  ProjectChanged: 409,
  TargetDateMoveRefused: 409,
  MissionNotDone: 409,
  MissionNotActive: 409,
  GateNotReady: 409,
  GateInProgress: 409,
  VisionChanged: 409,
  PmAlreadyOn: 409,
  PmMissionInVision: 409,
  PmSubjectClosed: 409,
  PmNotOn: 409,
  MissionHasOwnPm: 409,
  TaskTypeNameTaken: 409,
  TaskTypeIsDefault: 409,
  RelationExists: 409,
  TriageRefused: 409,
  MilestoneNotInProject: 422,
  InvalidPlannedVersion: 422,
  GateTaskNotInMission: 422,
  GateInMilestone: 422,
  GateAdoptionRefused: 422,
  GateCycle: 422,
  MissionHasNoPromise: 422,
  TeamCannotHoldGate: 422,
  RelationToSelf: 422,
  BlockingCycle: 422,
  ParentCycle: 422,
  TaskScopeMissing: 422,
  TaskTypeReplacementInvalid: 422,
  MemberNotInWorkspace: 422,
  StateNotInTeam: 422,
  WorkflowChangeRefused: 422,
  TriageRuleInvalid: 422
}

const domainErrorStatusByTag: ReadonlyMap<string, number> = new Map(Object.entries(domainErrorStatuses))

/** A task management domain error, with its status and its own fields; a refused batch has its refusal's status. */
export function domainError<ErrorType>(error: ErrorType) {
  if (!Schema.is(TaskBatchFailed)(error)) return taggedDomainError(error)

  const refusal = taggedDomainError(error.error)

  return refusal === undefined
    ? undefined
    : {
        tag: error._tag,
        status: refusal.status,
        message: error.message,
        details: {
          taskId: error.taskId,
          ...(error.key === undefined ? undefined : { key: error.key }),
          error: { _tag: refusal.tag, message: refusal.message, details: refusal.details }
        }
      }
}

function taggedDomainError<ErrorType>(error: ErrorType) {
  if (!(error instanceof Error) || !('_tag' in error) || !RuntimeType.isString(error._tag)) return

  const status = domainErrorStatusByTag.get(error._tag)

  if (status === undefined) return

  const details = Object.fromEntries(Object.entries(error).filter(([field]) => field !== '_tag'))

  return { tag: error._tag, status, message: error.message, details }
}

/** Request validation fails with 422 on Standard Schema routes, which are task management's Effect Schema routes. */
export function validationStatus<ErrorType>(error: ErrorType) {
  const validator = standardValidator(error)

  if (validator === undefined) return 400

  return 'invalidStatus' in validator && RuntimeType.isNumber(validator.invalidStatus) ? validator.invalidStatus : 422
}

/** What a failed validation answers: the field and what it expected, as Elysia's own message omits both in production. */
export function validationMessage<ErrorType>(error: ErrorType) {
  return (
    validationRefusal(error) ??
    (error instanceof ValidationError ? describeValidationIssue(error) : undefined) ??
    (error instanceof Error ? error.message : 'Validation failed')
  )
}

function describeValidationIssue(error: ValidationError) {
  const issue: unknown = error.valueError

  if (!RuntimeType.isObject(issue) || issue === null || !('message' in issue) || !RuntimeType.isString(issue.message))
    return undefined

  const field = 'path' in issue && Array.isArray(issue.path) ? issue.path.map(String).join('.') : ''

  return field === ''
    ? `Invalid ${error.type}: ${issue.message}`
    : `Invalid ${error.type} field ${field}: ${issue.message}`
}

/** What a refused value answers in place of the validation message, which quotes the value. */
function validationRefusal<ErrorType>(error: ErrorType) {
  const validator = standardValidator(error)

  return validator !== undefined && 'refused' in validator && RuntimeType.isString(validator.refused)
    ? validator.refused
    : undefined
}

/** The Standard Schema an Elysia ValidationError failed on: the route's own validator, or the one Elysia wraps. */
function standardValidator<ErrorType>(error: ErrorType) {
  if (!(error instanceof ValidationError)) return undefined
  const validator: unknown = error.validator

  if (!isStandard(validator) && !RuntimeType.isObject(validator)) return undefined

  if (isStandard(validator)) return validator

  return 'schema' in validator && isStandard(validator.schema) ? validator.schema : undefined
}

// An Effect Schema is a function, so a Standard Schema made from one is too.
function isStandard<Value>(value: Value): value is Value & object & { readonly '~standard': unknown } {
  return (RuntimeType.isObject(value) || RuntimeType.isFunction(value)) && '~standard' in value
}

/** The HTTP status a failure maps to, shared by HTTP routes and RPC procedures. */
export function errorStatus<ErrorType>(error: ErrorType) {
  const domain = domainError(error)

  if (domain !== undefined) return domain.status

  if (error instanceof OperationalHttpError || isHttpError(error)) return error.status

  if (error instanceof ApplicationError) return applicationErrorStatus(error)

  if (Schema.is(StorageQuotaExceeded)(error)) return 413

  if (Schema.is(KitOutdated)(error)) return 400

  const oversight = oversightError(error)

  if (oversight !== undefined) return oversight.status

  if (RuntimeType.isObject(error) && error !== null && 'code' in error) {
    if (error.code === 'VALIDATION') return validationStatus(error)

    if (error.code === 'NOT_FOUND') return 404
  }

  if (error instanceof Error && error.message === 'Authentication required') return 401

  return 500
}

/**
 * Refusals with no status of their own, which answer 500 and so must not take a new one here: a program replays a 500.
 * Each one's text is Kitman's own; a code that can carry a driver's or a provider's text does not belong here.
 */
const unstatusedRefusals: ReadonlySet<string> = new Set([
  'ATTEMPT_OPERATION_MISMATCH',
  'CHANGE_REQUEST_NOT_FOUND',
  'DELIVERY_ATTEMPT_IMMUTABLE',
  'DELIVERY_CHANGE_REQUEST_REPOSITORY_MISMATCH',
  'DELIVERY_CHANGE_REQUEST_TEAM_REQUIRED',
  'DELIVERY_IDENTITY_INCOMPLETE',
  'DELIVERY_OPERATION_MISMATCH',
  'DELIVERY_PIN_MISMATCH',
  'DELIVERY_POLICY_IMMUTABLE',
  'DELIVERY_POLICY_MISMATCH',
  'EFFECT_EXECUTION_ALREADY_SETTLED',
  'EFFECT_INTENT_DEADLINE_INVALID',
  'EFFECT_INTENT_NOT_AVAILABLE',
  'EFFECT_INTENT_PAYLOAD_CONFLICT',
  'EFFECT_RESERVATION_ALREADY_HELD',
  'EFFECT_RESERVATION_EXPIRED',
  'EFFECT_RESERVATION_FENCE_MISMATCH',
  'EFFECT_RESERVATION_NOT_EXPIRED',
  'EXTERNAL_EFFECT_DEADLINE_EXPIRED',
  'EXTERNAL_EFFECT_DEADLINE_INVALID',
  'EXTERNAL_EFFECT_IDENTITY_MISMATCH',
  'EXTERNAL_EFFECT_LOOKUP_UNSUPPORTED',
  'EXTERNAL_EFFECT_NOT_AVAILABLE',
  'EXTERNAL_EFFECT_REQUEST_CONFLICT',
  'EXTERNAL_EFFECT_TARGET_CONFLICT',
  'IDEMPOTENCY_CONFLICT',
  'INVALID_DELIVERY_SHA',
  'MERGE_GATE_BLOCKED',
  'OPERATION_NOT_ALLOWED',
  'PROTECTION_UNKNOWN',
  'RECONCILIATION_DEADLINE_EXPIRED',
  'RECONCILIATION_REQUIRED',
  'RECONCILIATION_UNAVAILABLE',
  'REPOSITORY_MISMATCH',
  'REVIEW_NOT_INDEPENDENT',
  'SAFE_RETRY_PROHIBITED',
  'UNSAFE_DELIVERY_EVIDENCE',
  'auto_not_offered',
  'change_request_not_found',
  'change_request_not_open',
  'conflict',
  'default_not_offered',
  'epic_landing',
  'install_superseded',
  'invalid_input',
  'kit_setup_digest_mismatch',
  'kit_setup_missing',
  'lifecycle_offboarding_contained',
  'no_person',
  'recommendation_not_offered',
  'run_file_not_uploading',
  'schedule_scope_mismatch',
  'secret_key_missing',
  'secret_keyring_invalid',
  'secret_undecryptable',
  'secret_unencryptable',
  'task_branch_busy',
  'task_run_unsettled',
  'trigger_unauthorized',
  'unsafe_external_effect_data'
])

/** Whether Kitman meant this failure, so its text is written for the reader. Any other text is for the API's log alone. */
export function isDeliberate<Failure>(failure: Failure) {
  return errorStatus(failure) !== 500 || (failure instanceof ApplicationError && unstatusedRefusals.has(failure.code))
}

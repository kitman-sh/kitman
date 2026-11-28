import type { KitmanAgentCapabilityName } from './agent-capabilities'

/**
 * A deliberately frozen, non-administrative capability set for a human's
 * foreground development runner. New capabilities require a new profile.
 */
export const PersonalDevelopmentProfileName = 'personal_development_v1' as const

export const PersonalDevelopmentProfileCapabilityNames = [
  'kitman_resolve_team_context',
  'kitman_list_accessible_teams',
  'kitman_get_task',
  'kitman_search_tasks',
  'kitman_list_task_dependencies',
  'kitman_list_repo_bindings',
  'kitman_list_task_members',
  'kitman_list_task_thread_entries',
  'kitman_list_task_sessions',
  'kitman_get_session',
  'kitman_list_session_updates',
  'kitman_get_context_pack_snapshot',
  'kitman_get_latest_context_pack',
  'kitman_get_context_pack_retrieval_ref',
  'kitman_get_context_pack',
  'kitman_record_context_relevance_feedback',
  'kitman_get_task_execution_record',
  'kitman_list_memories',
  'kitman_get_memory',
  'kitman_record_session_update',
  'kitman_record_task_thread_entry',
  'kitman_post_task_question',
  'kitman_record_decision',
  'kitman_record_blocker',
  'kitman_link_task_artifact',
  'kitman_create_task_asset_upload',
  'kitman_complete_task_asset_upload',
  'kitman_get_task_asset_download_url',
  'kitman_generate_handoff'
] as const satisfies readonly KitmanAgentCapabilityName[]

export const PersonalDevelopmentProfile = {
  name: PersonalDevelopmentProfileName,
  capabilityNames: PersonalDevelopmentProfileCapabilityNames
} as const

export type PersonalDevelopmentProfileName = typeof PersonalDevelopmentProfileName

import * as Schema from 'effect/Schema'
import { Id } from './common'

/** The release trigger that waits for a Mission's Tasks to close. */
export const ReleaseTriggerProjectValue = Schema.Literal('mission')

/** The Mission's layer of a release trigger, delivery target or base branch. */
export const SettingLayerProjectValue = Schema.Literal('mission')

/** The Input Default layer set on a Mission, also named by a When Clause's Input Defaults. */
export const InputLayerProjectValue = Schema.Literal('mission')

/** Why a Run released on merge: its Task is in no Mission. */
export const ReleaseFallbackNoProjectReason = Schema.Literal('no_mission')

/** A Release scope, Release Run or plan that cuts the Mission's version. */
export const ReleaseScopeProjectKind = Schema.Literal('mission')

/** The key a Release scope names its Mission by, as SQL over Run Inputs reads it too. */
export const ReleaseScopeProjectIdKey = 'missionId'

/** The Mission a Release scope names. */
export const ReleaseScopeProjectFields = {
  [ReleaseScopeProjectIdKey]: Schema.String,
  missionName: Schema.optionalKey(Schema.String)
}

/** The Mission a `release.due` names. */
export const ReleaseDueProjectId = Schema.Struct({ missionId: Schema.String })

/** The key a `release.due` says whether it closes its Mission by. */
export const ReleaseDueClosesProjectKey = 'closesMission'

/** Whether a `release.due` closes its Mission. */
export const ReleaseDueClosesProject = Schema.Struct({ closesMission: Schema.Boolean })

/** The aggregate and subject kind of a `release.due` Event, and the prefix of its ordering key. */
export const ReleaseDueEventProjectKind = Schema.Literal('mission')

/** A Run Context's Mission; its name is left out when a reader of the Run may not read it. */
export const RunContextProjectField = {
  mission: Schema.optionalKey(Schema.Struct({ id: Id, name: Schema.optionalKey(Schema.String) }))
}

/** The Loop that drafts a Mission's Update. */
export const ProjectUpdateLoopSlug = Schema.Literal('mission-update')

/** The subject kind of a Notification about a Mission's Update. */
export const NotificationProjectUpdateSubject = Schema.Literal('mission_update')

/** The subject kind of a Notification about a Mission. */
export const NotificationProjectSubject = Schema.Literal('mission')

/** The Loop capability that reads a Mission's activity. */
export const ReadProjectCapability = Schema.Literal('read_mission')

/** A live branch that is a Mission's target branch. */
export const LiveBranchProjectSource = Schema.Literal('mission')

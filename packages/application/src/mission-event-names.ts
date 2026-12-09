/** Recorded only by a Mission's completion; Event ingress refuses it from anywhere else. */
export const missionCompletedEvent = 'mission.completed'

/** Where `mission.completed` deduplication scopes start; ingress refuses them to any other Event. */
export const missionCompletedScope = 'mission_completed:'

/** Where `mission.completed` Event IDs start; ingress refuses them to any other Event. */
export const missionCompletedIdPrefix = 'mission-completed:'

import conductor from './conductor'

export const conductorLoop = { id: conductor.id }

export const pmConductorPurpose = 'pm:conductor'

/** A Conductor the PM started once after a Conductor or Land failed on its infrastructure. */
export const pmConductorAgainPurpose = 'pm:conductor-again'

export const pmConductorPurposes: ReadonlySet<string> = new Set([pmConductorPurpose, pmConductorAgainPurpose])

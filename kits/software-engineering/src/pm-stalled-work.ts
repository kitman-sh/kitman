import conductor from './conductor'
import release from './release'
import releaseSet from './release-set'

export const conductorLoop = { id: conductor.id }

export const pmConductorPurpose = 'pm:conductor'

/** A Conductor the PM started once after a Conductor or Land failed on its infrastructure. */
export const pmConductorAgainPurpose = 'pm:conductor-again'

export const pmConductorPurposes: ReadonlySet<string> = new Set([pmConductorPurpose, pmConductorAgainPurpose])

/** The Loops whose failed Run only its `release.finished` is followed for, which asks the lead before any retry. */
export const releaseLoops: ReadonlySet<string> = new Set([release.id, releaseSet.id])

/** The Loops of a PM itself: it answers none of their Questions and takes none of their Runs up. */
export const pmLoops: ReadonlySet<string> = new Set(['pm', 'pm-mission'])

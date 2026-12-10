import * as Schema from 'effect/Schema'

/** A Vision or standalone Mission already has a PM: its Run, which a second turn on would not replace. */
export class PmAlreadyOn extends Schema.TaggedError<PmAlreadyOn>()('PmAlreadyOn', {
  runId: Schema.String
}) {
  override get message() {
    return `A PM is already on: Run ${this.runId}`
  }
}

/** A Mission that serves a Vision is driven by its Vision's PM, so it gets none of its own. */
export class PmMissionInVision extends Schema.TaggedError<PmMissionInVision>()('PmMissionInVision', {
  missionId: Schema.String,
  visionId: Schema.String
}) {
  override get message() {
    return `The Mission serves Vision ${this.visionId}, whose PM drives it; turn on that Vision's PM instead`
  }
}

/** A completed or canceled Vision or Mission has nothing left to drive. */
export class PmSubjectClosed extends Schema.TaggedError<PmSubjectClosed>()('PmSubjectClosed', {
  status: Schema.String
}) {
  override get message() {
    return `A ${this.status} Vision or Mission gets no PM`
  }
}

/** Only the Vision's owner, the Mission's lead or a Workspace admin turns its PM on or off, in person. */
export class PmNotAllowed extends Schema.TaggedError<PmNotAllowed>()('PmNotAllowed', {}) {
  override get message() {
    return "Only the Vision's owner, the Mission's lead or a Workspace admin turns its PM on or off, in person"
  }
}

/** There is no PM to turn off. */
export class PmNotOn extends Schema.TaggedError<PmNotOn>()('PmNotOn', {}) {
  override get message() {
    return 'No PM is on'
  }
}

/** A Mission with a PM of its own joins no Vision until that PM is turned off. */
export class MissionHasOwnPm extends Schema.TaggedError<MissionHasOwnPm>()('MissionHasOwnPm', {
  missionId: Schema.String,
  runId: Schema.String
}) {
  override get message() {
    return `The Mission has its own PM, Run ${this.runId}; turn it off before it joins a Vision`
  }
}

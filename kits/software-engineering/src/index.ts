import allowHost from './allow-host'
import { Approved, ApprovalRefused, approved, ChangesWanted, LeftToPerson } from './approved'
import backport from './backport'
import {
  BaseBehind,
  baseLooked,
  blockersAwaited,
  BlockersConflict,
  BlockersHeld,
  NoneElsewhere,
  StillMissing
} from './blockers'
import build from './build'
import compareSetups, { CompareSetupsRefused } from './compare-setups'
import dedupe, { DedupeInput, DedupeOutput, dedupeJudgeOutputSchema } from './dedupe'
import deploy, {
  claimed,
  Cleared,
  guard,
  Held,
  promotedTo,
  Ran,
  ran,
  recorded,
  Recovered,
  recovered,
  Reported
} from './deploy'
import errand, { Blocked, Done, done, TooBig } from './errand'
import fileTasks from './file-tasks'
import hillclimb, {
  Calibrated,
  ChecksFailed,
  climbed,
  Discovered,
  discovered,
  Exhausted,
  external,
  Filed as ExternalFiled,
  GainGone,
  harnessed,
  Improved,
  Kept,
  measured,
  NoGain,
  Reverted,
  RevertUnconfirmed,
  TooNoisy,
  Unfiled,
  Unsafe
} from './hillclimb'
import firewatch, {
  AlertResolved,
  Concluded,
  concluded,
  FixDeclined,
  FixFailed,
  FixUnneeded,
  fixOffered,
  FixStarted,
  Folded,
  folded,
  investigated,
  Placed
} from './firewatch'
import { Implemented, implemented } from './implemented'
import { ConductorUnpublished, landed, relanded } from './landed'
import { Opened, opened } from './opened'
import { SurfaceLook, surfaceLooked } from './look'
import plan, {
  Based,
  BranchBroken,
  branchChecked,
  BranchFailing,
  branchRepaired,
  BranchUnverified,
  BranchVerified,
  branchVerified,
  RepairTried,
  buildTried,
  Built,
  chosen,
  delivered,
  Delivered,
  drafted,
  Drafted,
  Failed,
  failureAnswered,
  FileAsTasks,
  filed,
  Filed,
  Finish,
  ImplementNow,
  MergeAgain,
  Merged,
  mergeTried,
  NotCaughtUp,
  PlanApproved,
  planReviewed,
  Rebuild,
  Refine,
  refined,
  retried,
  RetryBehind,
  SkipIt,
  Skipped,
  Steer,
  StopHere,
  Stopped,
  integrationCaughtUp,
  ticketBased,
  ticketBuilt,
  ticketCaughtUp
} from './plan'
import missionUpdate, { posted, written } from './mission-update'
import pm, { PmSubjectMissing } from './pm'
import pmMission from './pm-mission'
import talkToPm from './talk-to-pm'
import {
  BaseUnpinned,
  DisputeStands,
  FindingsReturned,
  Fixed,
  fixed,
  Halted,
  rallied,
  Reviewed,
  reviewed,
  RoundCap,
  SameEvidence,
  Settled,
  Unchanged
} from './rallied'
import { BaseVerified, NotNeeded, Reproduced, reproduced } from './reproduced'
import release, {
  adopt,
  Adopted,
  approve,
  Approved as ReleaseApproved,
  Cut,
  cut,
  Deployed,
  DeployFailed,
  DeployNotReady,
  DeployReady,
  deployReady,
  deployStep,
  Drafted as ReleaseDrafted,
  Edit,
  gate,
  Gated,
  GateFailed,
  Landed as ReleaseLanded,
  landStep,
  NothingToLand,
  NothingToRelease,
  NotDeployed,
  NotLanded,
  notes,
  publish,
  Published,
  Rejected,
  ServicesNotStarted,
  TagTaken,
  VersionTaken
} from './release'
import releaseSet, { setApproved, setDrafted, setReleased } from './release-set'
import research, { researched, researchReviewed } from './research'
import hindsight, { found, improved, proposed } from './hindsight'
import land from './land'
import landEpic from './land-epic'
import settleBranch from './settle-branch'
import syncBranch from './sync-branch'
import revert from './revert'
import review, {
  Built as ReviewBuilt,
  Checked,
  checked,
  Done as ReviewDone,
  Fixed as ReviewFixed,
  followedUp,
  judged,
  Posted,
  Ranged,
  ranged,
  ReviewBaseUnpinned,
  ReviewDiffEmpty,
  Reviewed as ReviewReviewed,
  ReviewSeat,
  ReviewSeats,
  reviewSeats,
  ReviewTargetMissing,
  seated,
  SeatOutput
} from './review'
import conductor, {
  Again,
  answered,
  backported,
  backportStarted,
  blockerRechecked,
  caughtUp,
  Charge as ConductorCharge,
  CiFix,
  CiFixDue,
  ciFixAimed,
  ciFixed,
  ciFixOverran,
  conflictLooked,
  epicLanded,
  FailedAgain,
  failureRechecked,
  filesReviewed,
  ForgePolled,
  forgeRechecked,
  handedBack,
  stopAsked,
  LeftStopped,
  stopLeftToPerson,
  TryAgain,
  Unanswered,
  HandedBack,
  headFixed,
  headReviewed,
  heldReady,
  landingTried,
  Landed,
  Left,
  looked,
  MergedElsewhere,
  landedInLine,
  carLanded,
  mergedOnTurn,
  NeedsYou,
  Onward,
  Passed,
  pushSeen,
  pushShown,
  queueFailureCleared,
  queueFailureWeighed,
  queueLanded,
  QueueLooked,
  queueLooked,
  Ready,
  released,
  replied,
  reran,
  reviewReused,
  roundAllowed,
  RoundsSpent,
  RoundTaken,
  StillAhead,
  Conducting,
  targetChecked,
  targetLooked,
  TargetMoved,
  TargetPassed,
  targetReread,
  targetVerified,
  targetWatched,
  Waited,
  waitedOut,
  Wanted,
  Watching
} from './conductor'
import { BuildBlocked, RebuildUnchanged, Rebuilt, standing, TakenOver } from './standing'
import { ChangeBuilt, isNothingToDo, NothingToDo } from './build-schemas'
import sweep, {
  Assessed,
  assessed,
  batched,
  Closed,
  closed,
  LeftOpen,
  Listed,
  listed,
  Mended,
  mended,
  Moved,
  NothingLeft,
  NothingToSweep,
  Superseded,
  superseded,
  Verified
} from './sweep'
import {
  Baton,
  Car,
  EvictedCar,
  prefixChecked,
  trainChecked,
  trainRechecked,
  TrainFailing,
  TrainGate,
  TrainGreen,
  TrainOff,
  trainTargetChecked,
  TrainTargetRed,
  TrainTested,
  trainTested,
  trainVerified,
  trainWatched
} from './train'
import { runnerStopped } from './runner-stopped'
import tidy, { NothingWorthIt, Surveyed, surveyed, Tidied, tidied } from './tidy'

/** The Kit's Loops, by id; a fork spreads the one it replaces. */
export const loops = {
  'allow-host': allowHost,
  backport,
  build,
  'compare-setups': compareSetups,
  dedupe,
  deploy,
  errand,
  'file-tasks': fileTasks,
  hillclimb,
  firewatch,
  plan,
  'mission-update': missionUpdate,
  pm,
  'pm-mission': pmMission,
  'talk-to-pm': talkToPm,
  release,
  'release-set': releaseSet,
  research,
  hindsight,
  land,
  'land-epic': landEpic,
  'sync-branch': syncBranch,
  'settle-branch': settleBranch,
  review,
  revert,
  conductor,
  sweep,
  tidy
} as const

/** The Steps the Kit defines, by name, for a Loop of your own to call or a fork to replace with a Layer. */
export const steps = {
  approved,
  baseLooked,
  blockersAwaited,
  branchChecked,
  branchRepaired,
  branchVerified,
  buildTried,
  chosen,
  delivered,
  done,
  drafted,
  failureAnswered,
  filed,
  implemented,
  landed,
  relanded,
  mergeTried,
  opened,
  planReviewed,
  rallied,
  reviewed,
  surfaceLooked,
  fixed,
  refined,
  reproduced,
  retried,
  standing,
  integrationCaughtUp,
  ticketBased,
  ticketBuilt,
  ticketCaughtUp,
  listed,
  assessed,
  batched,
  mended,
  superseded,
  closed,
  discovered,
  harnessed,
  climbed,
  external,
  measured,
  surveyed,
  tidied,
  ranged,
  checked,
  seated,
  judged,
  followedUp,
  looked,
  pushShown,
  pushSeen,
  reviewReused,
  blockerRechecked,
  forgeRechecked,
  caughtUp,
  runnerStopped,
  targetChecked,
  targetReread,
  waitedOut,
  roundAllowed,
  failureRechecked,
  ciFixAimed,
  ciFixed,
  ciFixOverran,
  reran,
  replied,
  answered,
  filesReviewed,
  headReviewed,
  headFixed,
  handedBack,
  stopLeftToPerson,
  stopAsked,
  targetVerified,
  targetLooked,
  targetWatched,
  heldReady,
  carLanded,
  landedInLine,
  mergedOnTurn,
  prefixChecked,
  queueFailureCleared,
  queueFailureWeighed,
  queueLanded,
  queueLooked,
  conflictLooked,
  trainChecked,
  trainRechecked,
  trainTargetChecked,
  trainTested,
  trainVerified,
  trainWatched,
  landingTried,
  epicLanded,
  released,
  backported,
  backportStarted,
  guard,
  claim: claimed,
  run: ran,
  record: recorded,
  recover: recovered,
  gate,
  cut,
  notes,
  approve,
  land: landStep,
  ready: deployReady,
  publish,
  adopt,
  deploy: deployStep,
  setDrafted,
  setApproved,
  setReleased,
  promote: promotedTo,
  folded,
  investigated,
  concluded,
  fixOffered,
  researched,
  researchReviewed,
  found,
  proposed,
  improved,
  written,
  posted
} as const

export { Approved, ApprovalRefused, approved, ChangesWanted, LeftToPerson }

export { Blocked, Done, done, TooBig }

export { BaseVerified, NotNeeded, Reproduced, reproduced }

export { Implemented, implemented }

export { Opened, opened }

export { BuildBlocked, RebuildUnchanged, Rebuilt, standing, TakenOver }

export { ConductorUnpublished, relanded }

export { ChangeBuilt, isNothingToDo, NothingToDo }

export { landed }

export { SurfaceLook, surfaceLooked }

/** What Release's Steps end in, for a Layer that replaces one. */
export {
  Adopted,
  ReleaseApproved,
  Cut,
  Deployed,
  DeployFailed,
  DeployNotReady,
  DeployReady,
  ReleaseDrafted,
  Edit,
  Gated,
  GateFailed,
  ReleaseLanded,
  NothingToLand,
  NothingToRelease,
  NotDeployed,
  NotLanded,
  Published,
  Rejected,
  ServicesNotStarted,
  TagTaken,
  VersionTaken
}

/** What the Deploy Loop's Steps end in, for a Layer that replaces one. */
export { Cleared, Held, Ran, Recovered, Reported }

/** What Sweep's and Hillclimb's Steps end in, for a Layer that replaces one. */
export {
  Assessed,
  Closed,
  LeftOpen,
  Listed,
  Mended,
  Moved,
  NothingLeft,
  NothingToSweep,
  Superseded,
  Verified,
  Calibrated,
  ChecksFailed,
  Discovered,
  Exhausted,
  ExternalFiled,
  GainGone,
  Improved,
  Kept,
  NoGain,
  Reverted,
  RevertUnconfirmed,
  TooNoisy,
  Unfiled,
  Unsafe
}

export {
  BaseUnpinned,
  DisputeStands,
  FindingsReturned,
  Fixed,
  fixed,
  Halted,
  rallied,
  Reviewed,
  reviewed,
  RoundCap,
  SameEvidence,
  Settled,
  Unchanged
}

export { NothingWorthIt, Surveyed, surveyed, Tidied, tidied }

/** What Firewatch's Steps end in, for a Layer that replaces one. */
export {
  AlertResolved,
  Concluded,
  concluded,
  FixDeclined,
  FixFailed,
  FixUnneeded,
  fixOffered,
  FixStarted,
  Folded,
  folded,
  investigated,
  Placed
}

export { researched, researchReviewed }

export { found, improved, proposed }

export { posted, written }

export { BaseBehind, baseLooked, blockersAwaited, BlockersConflict, BlockersHeld, NoneElsewhere, StillMissing }

export {
  Based,
  BranchBroken,
  branchChecked,
  BranchFailing,
  branchRepaired,
  BranchUnverified,
  BranchVerified,
  branchVerified,
  RepairTried,
  buildTried,
  Built,
  chosen,
  delivered,
  Delivered,
  drafted,
  Drafted,
  Failed,
  failureAnswered,
  FileAsTasks,
  filed,
  Filed,
  Finish,
  ImplementNow,
  MergeAgain,
  Merged,
  mergeTried,
  NotCaughtUp,
  PlanApproved,
  planReviewed,
  Rebuild,
  Refine,
  refined,
  retried,
  RetryBehind,
  SkipIt,
  Skipped,
  Steer,
  StopHere,
  Stopped,
  integrationCaughtUp,
  ticketBased,
  ticketBuilt,
  ticketCaughtUp
}

/** What a train's Steps take and end in, for a Layer that replaces one. */
export {
  Baton,
  Car,
  EvictedCar,
  QueueLooked,
  TrainFailing,
  TrainGate,
  TrainGreen,
  TrainOff,
  TrainTargetRed,
  TrainTested
}

/** What Conductor's Steps end in, and what they carry, for a Layer that replaces one. */
export {
  Again,
  CiFix,
  CiFixDue,
  FailedAgain,
  ForgePolled,
  HandedBack,
  Landed,
  Left,
  MergedElsewhere,
  NeedsYou,
  Onward,
  Passed,
  Ready,
  StillAhead,
  LeftStopped,
  TryAgain,
  Unanswered,
  RoundsSpent,
  RoundTaken,
  ConductorCharge,
  Conducting,
  TargetMoved,
  TargetPassed,
  Waited,
  Wanted,
  Watching
}

/** What Review's Steps end in; those named as another Step's result take `Review` before their names. */
export {
  ReviewBuilt,
  Checked,
  checked,
  ReviewDone,
  ReviewFixed,
  followedUp,
  judged,
  Posted,
  Ranged,
  ranged,
  ReviewBaseUnpinned,
  ReviewDiffEmpty,
  ReviewReviewed,
  ReviewSeat,
  ReviewSeats,
  reviewSeats,
  ReviewTargetMissing,
  seated,
  SeatOutput
}

export {
  allowHost,
  backport,
  build,
  compareSetups,
  CompareSetupsRefused,
  dedupe,
  DedupeInput,
  DedupeOutput,
  dedupeJudgeOutputSchema,
  deploy,
  errand,
  fileTasks,
  hillclimb,
  firewatch,
  plan,
  missionUpdate,
  pm,
  pmMission,
  PmSubjectMissing,
  talkToPm,
  release,
  releaseSet,
  research,
  hindsight,
  land,
  landEpic,
  syncBranch,
  settleBranch,
  review,
  revert,
  conductor,
  sweep,
  tidy
}

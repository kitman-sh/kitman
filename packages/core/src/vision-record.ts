import * as Schema from 'effect/Schema'
import { Timestamp } from './common'
import { MissionProposalDiff } from './proposal'
import { isWholeNumber, Numeric } from './schema'
import { TokenTotal } from './tokens'

/** The kinds of data a Vision's PM reads to rank Missions, each as its Run's Delivery Owner may see it. */
export const VisionRecordKinds = [
  'runs',
  'bug_tasks',
  'firewatch_runs',
  'releases',
  'unplanned_tasks',
  'inbox',
  'description',
  'measures',
  'missions',
  'proposals',
  'teams'
] as const

export type VisionRecordKind = (typeof VisionRecordKinds)[number]

/** How a Run stands: `partial` completed with parts missing, and `running` is any Run that has not settled. */
export const VisionRunOutcomes = ['running', 'succeeded', 'partial', 'failed', 'stopped'] as const

export type VisionRunOutcome = (typeof VisionRunOutcomes)[number]

/** The most items one page holds. */
export const visionRecordPageLimit = 100

const Filter = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))

export const VisionRecordQuery = Schema.Struct({
  read: Schema.Literals(VisionRecordKinds),
  /** One item by its id, a Task also by its key and a Release by its tag, with its texts whole. */
  id: Schema.optionalKey(Filter),
  /** Runs unsettled or settled since; Releases published, Tasks created and Inbox items changed since. */
  since: Schema.optionalKey(Timestamp),
  outcome: Schema.optionalKey(Schema.Literals(VisionRunOutcomes)),
  loop: Schema.optionalKey(Filter),
  limit: Schema.optionalKey(
    Numeric.check(isWholeNumber, Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(visionRecordPageLimit))
  ),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)))
})

export type VisionRecordQuery = typeof VisionRecordQuery.Type

const Named = Schema.Struct({ id: Schema.String, name: Schema.String })

/** The Mission a Task or Run is in; `hidden` when the reader may not see it. */
const InMission = Schema.Union([Named, Schema.Struct({ hidden: Schema.Literal(true) })])

/** Tokens of a Run and the Runs below it; any unreported attempt makes them a lower bound. */
export const VisionRunSpend = Schema.Struct({ tokens: TokenTotal, unreportedAttempts: Schema.Int })

export type VisionRunSpend = typeof VisionRunSpend.Type

export const VisionRecordRun = Schema.Struct({
  id: Schema.String,
  loop: Schema.String,
  outcome: Schema.Literals(VisionRunOutcomes),
  /** The Run that called it, whose spend counts this one's too. */
  parentRunId: Schema.optionalKey(Schema.String),
  task: Schema.optionalKey(Schema.Struct({ key: Schema.String, title: Schema.String })),
  mission: Schema.optionalKey(InMission),
  createdAt: Timestamp,
  endedAt: Schema.optionalKey(Timestamp),
  failure: Schema.optionalKey(Schema.String),
  failedSteps: Schema.optionalKey(
    Schema.Array(Schema.Struct({ step: Schema.String, failure: Schema.optionalKey(Schema.String) }))
  ),
  /** How many more Steps failed than a list shows; reading the Run by its id gives all of them. */
  moreFailedSteps: Schema.optionalKey(Schema.Int),
  spend: VisionRunSpend,
  /** The title of the alert a Firewatch Run investigates. */
  alert: Schema.optionalKey(Schema.String),
  /** Whether a Firewatch Run started a fix. */
  fix: Schema.optionalKey(Schema.String)
})

export type VisionRecordRun = typeof VisionRecordRun.Type

export const VisionRecordTask = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  title: Schema.String,
  description: Schema.optionalKey(Schema.String),
  state: Schema.String,
  /** `urgent`, `high`, `medium`, `low` or `none`. */
  priority: Schema.String,
  team: Schema.String,
  mission: Schema.optionalKey(InMission),
  createdAt: Timestamp
})

export type VisionRecordTask = typeof VisionRecordTask.Type

export const VisionRecordRelease = Schema.Struct({
  id: Schema.String,
  tag: Schema.String,
  title: Schema.optionalKey(Schema.String),
  repository: Schema.String,
  prerelease: Schema.Boolean,
  publishedAt: Timestamp,
  notes: Schema.optionalKey(Schema.String),
  /** The keys of the Vision's Tasks it released. */
  visionTasks: Schema.Array(Schema.String)
})

export type VisionRecordRelease = typeof VisionRecordRelease.Type

export const VisionRecordInboxItem = Schema.Struct({
  subject: Schema.Struct({ kind: Schema.String, id: Schema.String }),
  /** What it asks the person to do; none when it only tells them. */
  action: Schema.optionalKey(Schema.String),
  title: Schema.String,
  body: Schema.String,
  latestAt: Timestamp
})

export type VisionRecordInboxItem = typeof VisionRecordInboxItem.Type

/** Why a measure shows no value. */
export const MeasureNoValue = Schema.Literals([
  /** Nobody recorded a value of a measure people record. */
  'unrecorded',
  /** No change it counts has happened since it was added and its Vision became active. */
  'no_change',
  /** It waits for the next fire of its recording Schedule that records: none has fired, or none since a change. */
  'awaiting_schedule',
  /** A change it counts has happened, so Kitman should have recorded a value. */
  'overdue',
  /** It has values, from work not every reader of the Vision may see. */
  'hidden'
])

export type MeasureNoValue = typeof MeasureNoValue.Type

export const VisionRecordMeasure = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  unit: Schema.String,
  direction: Schema.Literals(['up', 'down']),
  target: Schema.Finite,
  baseline: Schema.optionalKey(Schema.Finite),
  /** Its newest values, newest first. */
  values: Schema.Array(Schema.Struct({ value: Schema.Finite, at: Schema.String })),
  /** What a catalog measure counts. */
  counts: Schema.optionalKey(Schema.String),
  noValue: Schema.optionalKey(MeasureNoValue),
  /** Why an `overdue` measure should have a value. */
  overdueReason: Schema.optionalKey(Schema.String)
})

export type VisionRecordMeasure = typeof VisionRecordMeasure.Type

export const VisionRecordMission = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  status: Schema.String,
  /** The Promise of the mission Proposal it was made from. */
  promise: Schema.optionalKey(Schema.String)
})

export type VisionRecordMission = typeof VisionRecordMission.Type

/** An open mission Proposal for the Vision; `ours` when its Vision's PM filed it, so this PM may revise or withdraw it. */
export const VisionRecordProposal = Schema.Struct({
  proposalId: Schema.String,
  revision: Schema.Int,
  status: Schema.String,
  ours: Schema.Boolean,
  mission: MissionProposalDiff
})

export type VisionRecordProposal = typeof VisionRecordProposal.Type

const pageOf = <Kind extends VisionRecordKind, Item extends Schema.Top>(read: Kind, item: Item) =>
  Schema.Struct({
    read: Schema.Literal(read),
    /** How many items match, on every page together. */
    total: Schema.Int,
    items: Schema.Array(item),
    /** The `cursor` of the next page; none on the last. */
    next: Schema.optionalKey(Schema.String)
  })

export const VisionRecordPage = Schema.Union([
  pageOf('runs', VisionRecordRun),
  pageOf('bug_tasks', VisionRecordTask),
  pageOf('firewatch_runs', VisionRecordRun),
  pageOf('releases', VisionRecordRelease),
  pageOf('unplanned_tasks', VisionRecordTask),
  pageOf('inbox', VisionRecordInboxItem),
  pageOf('description', Schema.String),
  pageOf('measures', VisionRecordMeasure),
  pageOf('missions', VisionRecordMission),
  pageOf('proposals', VisionRecordProposal),
  pageOf('teams', Named)
])

export type VisionRecordPage = typeof VisionRecordPage.Type

/** What the record holds for a shape to rank by, counted; Runs, Firewatch Runs and Releases since its last shape. */
export const VisionRecordTotals = Schema.Struct({
  runs: Schema.Struct({
    outcomes: Schema.Struct({
      running: Schema.Int,
      succeeded: Schema.Int,
      partial: Schema.Int,
      failed: Schema.Int,
      stopped: Schema.Int
    }),
    spend: VisionRunSpend
  }),
  bugTasks: Schema.Int,
  firewatchRuns: Schema.Int,
  releases: Schema.Int,
  unplannedTasks: Schema.Int
})

export type VisionRecordTotals = typeof VisionRecordTotals.Type

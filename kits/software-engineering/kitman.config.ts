import { defineKit } from '@kitman-sh/sdk/loop'
import {
  backport,
  build,
  deploy,
  errand,
  fileTasks,
  hillclimb,
  firewatch,
  plan,
  missionUpdate,
  pm,
  pmMission,
  release,
  releaseSet,
  research,
  hindsight,
  land,
  landEpic,
  review,
  revert,
  shepherd,
  sweep,
  talkToPm,
  tidy
} from './src/index'

/** Its Loops by id, for a fork to spread the one it replaces, and the Steps it defines with their outcomes. */
export {
  loops,
  steps,
  approved,
  Approved,
  ApprovalRefused,
  ChangesWanted,
  LeftToPerson,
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
  SeatOutput,
  done,
  Done,
  Blocked,
  TooBig,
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
  PlanApproved,
  planReviewed,
  Rebuild,
  Refine,
  refined,
  retried,
  SkipIt,
  Skipped,
  Steer,
  StopHere,
  Stopped,
  ticketBuilt,
  opened,
  Opened,
  rallied,
  BaseUnpinned,
  DisputeStands,
  FindingsReturned,
  Fixed,
  Halted,
  Reviewed,
  RoundCap,
  SameEvidence,
  Settled,
  Unchanged,
  surveyed,
  Surveyed,
  tidied,
  Tidied,
  NothingWorthIt,
  folded,
  Folded,
  AlertResolved,
  Placed,
  investigated,
  concluded,
  Concluded,
  fixOffered,
  FixDeclined,
  FixStarted,
  FixFailed,
  FixUnneeded,
  researched,
  researchReviewed,
  found,
  proposed,
  improved,
  written,
  posted,
  reproduced,
  Reproduced,
  BaseVerified,
  NotNeeded,
  implemented,
  Implemented,
  standing,
  TakenOver,
  Rebuilt,
  BuildBlocked,
  RebuildUnchanged,
  landed,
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
} from './src/index'

/** Build's Output: a ChangeRequest it made, or nothing to do. */
export { ChangeBuilt, isNothingToDo, NothingToDo } from './src/index'

/** What Shepherd's ci-fix agent answers, for a Layer that replaces `ciFixed`. */
export { CiFix } from './src/index'

/** What Release's Steps end in, for a Layer that replaces one or a Loop of your own that calls them. */
export {
  Cut,
  Deployed,
  DeployFailed,
  Edit,
  Gated,
  GateFailed,
  NothingToLand,
  NothingToRelease,
  NotDeployed,
  NotLanded,
  Published,
  Rejected,
  ReleaseApproved,
  ReleaseDrafted,
  ReleaseLanded,
  TagTaken,
  VersionTaken
} from './src/index'

/** Where an Agent's Step goes when the Runner's default Harness cannot run, such as Claude Code out of quota. */
const fallbacks = [{ harness: 'pi' }]

/** Gemini 4 Neon on Antigravity, on a Google subscription; Antigravity takes the Agent's effort as its own. */
const neon = { harness: 'antigravity', model: 'gemini-4-neon' }

/** Opus 5.5 on Antigravity, on the same Google subscription as Neon but under its own limits. */
const antigravityOpus = { harness: 'antigravity', model: 'claude-opus-5-5' }

/**
 * Reviews run on Pi, off the Claude subscription, with another model family checking Opus's work; pi's `--model` is a
 * fuzzy pattern with no alias for the latest Sol, so it is pinned and bumped here. When Codex is out of quota, Gemini 4
 * Neon reviews at medium effort, then Opus on Antigravity, both still off the Claude subscription, and then Opus on
 * Claude Code.
 */
const reviewer = {
  harness: 'pi',
  model: 'openai-codex/gpt-6.2-sol',
  fallbacks: [
    { ...neon, effort: 'medium' as const },
    { ...antigravityOpus, effort: 'medium' as const },
    { harness: 'claude', model: 'opus', effort: 'medium' as const }
  ]
}

/** Kitman's Kit for building software: its Loops, the Agents they run, and the skills those use. */
export default defineKit({
  loops: [
    backport,
    build,
    deploy,
    errand,
    fileTasks,
    hillclimb,
    firewatch,
    plan,
    missionUpdate,
    pm,
    pmMission,
    talkToPm,
    release,
    releaseSet,
    research,
    hindsight,
    land,
    landEpic,
    review,
    revert,
    shepherd,
    sweep,
    tidy
  ],
  // Each Agent lists the skills its role uses and opts into the tools it needs; the Run's other Kit skills it loads by
  // name. A Step whose Kits lack a listed skill is told so, and the shipped prompts keep their fallbacks.
  agents: {
    // Implementers run on Claude Code, and out of quota on Gemini 4 Neon rather than on Pi; where neither can run, the
    // Step waits for the earliest known reset.
    implementer: {
      harness: 'claude',
      effort: 'medium',
      fallbacks: [neon],
      skills: ['tdd', 'diagnosing-bugs'],
      instructions: { file: 'agents/implementer.md' }
    },
    'planned-implementer': { extends: 'implementer', effort: 'low' },
    reviewer: { ...reviewer, effort: 'high', instructions: { file: 'agents/reviewer.md' } },
    'code-reviewer': { extends: 'reviewer', skills: ['code-review'] },
    'quality-reviewer': {
      extends: 'reviewer',
      skills: ['code-review-and-quality', 'security-and-hardening']
    },
    'plan-reviewer': {
      extends: 'reviewer',
      fallbacks: [
        { ...neon, effort: 'medium' as const },
        { ...antigravityOpus, effort: 'high' as const },
        { harness: 'claude', model: 'opus', effort: 'high' as const }
      ],
      instructions: { file: 'agents/plan-reviewer.md' }
    },
    planner: {
      harness: 'claude',
      model: 'opus',
      effort: 'high',
      fallbacks,
      skills: ['grilling', 'domain-modeling'],
      instructions: { file: 'agents/planner.md' }
    },
    releaser: {
      effort: 'medium',
      fallbacks,
      skills: ['git-workflow-and-versioning', 'shipping-and-launch'],
      instructions: { file: 'agents/releaser.md' }
    },
    investigator: {
      effort: 'high',
      fallbacks,
      tools: ['web'],
      skills: ['diagnosing-bugs'],
      instructions: { file: 'agents/investigator.md' }
    },
    climber: { extends: 'investigator', skills: ['performance-optimization'] },
    surveyor: { extends: 'investigator', tools: ['subagents'], skills: ['codebase-design'] },
    researcher: {
      effort: 'high',
      fallbacks,
      tools: ['web'],
      skills: ['research'],
      instructions: { file: 'agents/researcher.md' }
    },
    writer: { effort: 'medium', fallbacks, instructions: { file: 'agents/writer.md' } },
    pm: {
      effort: 'high',
      fallbacks,
      skills: ['pm', 'grilling'],
      instructions: { file: 'agents/pm.md' }
    }
  },
  setup: {
    instructions: 'INSTRUCTIONS.md',
    // The Kit's own skills, then Matt Pocock's, then Addy Osmani's where Matt's have no counterpart, then the stack skills,
    // which load by name and are named in a Step's brief when the checkout fits their appliesTo.
    skills: [
      {
        name: 'onboard-repository',
        policy: 'recommended',
        source: { kind: 'local_path', path: 'skills/onboard-repository' }
      },
      { name: 'pm', policy: 'recommended', source: { kind: 'local_path', path: 'skills/pm' } },
      {
        name: 'wayfinder',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/wayfinder'
        }
      },
      {
        name: 'ask-matt',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/ask-matt'
        }
      },
      {
        name: 'code-review',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/code-review'
        }
      },
      {
        name: 'codebase-design',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/codebase-design'
        }
      },
      {
        name: 'diagnosing-bugs',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/diagnosing-bugs'
        }
      },
      {
        name: 'domain-modeling',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/domain-modeling'
        }
      },
      {
        name: 'grill-with-docs',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/grill-with-docs'
        }
      },
      {
        name: 'implement',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/implement'
        }
      },
      {
        name: 'implement-spec',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/implement-spec'
        }
      },
      {
        name: 'improve-codebase-architecture',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/improve-codebase-architecture'
        }
      },
      {
        name: 'pr',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/pr'
        }
      },
      {
        name: 'prototype',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/prototype'
        }
      },
      {
        name: 'research',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/research'
        }
      },
      {
        name: 'retro',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/retro'
        }
      },
      {
        name: 'setup-matt-pocock-skills',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/setup-matt-pocock-skills'
        }
      },
      {
        name: 'tdd',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/tdd'
        }
      },
      {
        name: 'to-spec',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/to-spec'
        }
      },
      {
        name: 'to-tickets',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/to-tickets'
        }
      },
      {
        name: 'triage',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/triage'
        }
      },
      {
        name: 'wizard',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/engineering/wizard'
        }
      },
      {
        name: 'grill-me',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/productivity/grill-me'
        }
      },
      {
        name: 'grilling',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/productivity/grilling'
        }
      },
      {
        name: 'handoff',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/productivity/handoff'
        }
      },
      {
        name: 'teach',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/productivity/teach'
        }
      },
      {
        name: 'to-questionnaire',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/productivity/to-questionnaire'
        }
      },
      {
        name: 'wait-what',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/productivity/wait-what'
        }
      },
      {
        name: 'writing-for-agents',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/mattpocock/skills.git',
          ref: 'a496f5513d4a4cf889bc48e189e579f4b0bdf6aa',
          path: 'skills/productivity/writing-for-agents'
        }
      },
      {
        name: 'api-and-interface-design',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/addyosmani/agent-skills.git',
          ref: 'eb07f19f52c2669f2364897aaa293e2aaddd7b1c',
          path: 'skills/api-and-interface-design'
        }
      },
      {
        name: 'browser-testing-with-devtools',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/addyosmani/agent-skills.git',
          ref: 'eb07f19f52c2669f2364897aaa293e2aaddd7b1c',
          path: 'skills/browser-testing-with-devtools'
        }
      },
      {
        name: 'ci-cd-and-automation',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/addyosmani/agent-skills.git',
          ref: 'eb07f19f52c2669f2364897aaa293e2aaddd7b1c',
          path: 'skills/ci-cd-and-automation'
        }
      },
      {
        name: 'code-review-and-quality',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/addyosmani/agent-skills.git',
          ref: 'eb07f19f52c2669f2364897aaa293e2aaddd7b1c',
          path: 'skills/code-review-and-quality'
        }
      },
      {
        name: 'code-simplification',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/addyosmani/agent-skills.git',
          ref: 'eb07f19f52c2669f2364897aaa293e2aaddd7b1c',
          path: 'skills/code-simplification'
        }
      },
      {
        name: 'constraint-driven-development',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/addyosmani/agent-skills.git',
          ref: 'eb07f19f52c2669f2364897aaa293e2aaddd7b1c',
          path: 'skills/constraint-driven-development'
        }
      },
      {
        name: 'context-engineering',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/addyosmani/agent-skills.git',
          ref: 'eb07f19f52c2669f2364897aaa293e2aaddd7b1c',
          path: 'skills/context-engineering'
        }
      },
      {
        name: 'deprecation-and-migration',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/addyosmani/agent-skills.git',
          ref: 'eb07f19f52c2669f2364897aaa293e2aaddd7b1c',
          path: 'skills/deprecation-and-migration'
        }
      },
      {
        name: 'doubt-driven-development',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/addyosmani/agent-skills.git',
          ref: 'eb07f19f52c2669f2364897aaa293e2aaddd7b1c',
          path: 'skills/doubt-driven-development'
        }
      },
      {
        name: 'frontend-ui-engineering',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/addyosmani/agent-skills.git',
          ref: 'eb07f19f52c2669f2364897aaa293e2aaddd7b1c',
          path: 'skills/frontend-ui-engineering'
        }
      },
      {
        name: 'git-workflow-and-versioning',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/addyosmani/agent-skills.git',
          ref: 'eb07f19f52c2669f2364897aaa293e2aaddd7b1c',
          path: 'skills/git-workflow-and-versioning'
        }
      },
      {
        name: 'idea-refine',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/addyosmani/agent-skills.git',
          ref: 'eb07f19f52c2669f2364897aaa293e2aaddd7b1c',
          path: 'skills/idea-refine'
        }
      },
      {
        name: 'incremental-implementation',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/addyosmani/agent-skills.git',
          ref: 'eb07f19f52c2669f2364897aaa293e2aaddd7b1c',
          path: 'skills/incremental-implementation'
        }
      },
      {
        name: 'observability-and-instrumentation',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/addyosmani/agent-skills.git',
          ref: 'eb07f19f52c2669f2364897aaa293e2aaddd7b1c',
          path: 'skills/observability-and-instrumentation'
        }
      },
      {
        name: 'performance-optimization',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/addyosmani/agent-skills.git',
          ref: 'eb07f19f52c2669f2364897aaa293e2aaddd7b1c',
          path: 'skills/performance-optimization'
        }
      },
      {
        name: 'security-and-hardening',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/addyosmani/agent-skills.git',
          ref: 'eb07f19f52c2669f2364897aaa293e2aaddd7b1c',
          path: 'skills/security-and-hardening'
        }
      },
      {
        name: 'shipping-and-launch',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/addyosmani/agent-skills.git',
          ref: 'eb07f19f52c2669f2364897aaa293e2aaddd7b1c',
          path: 'skills/shipping-and-launch'
        }
      },
      {
        name: 'source-driven-development',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/addyosmani/agent-skills.git',
          ref: 'eb07f19f52c2669f2364897aaa293e2aaddd7b1c',
          path: 'skills/source-driven-development'
        }
      },
      {
        name: 'improve',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/shadcn/improve.git',
          ref: 'cac56e1ebd3c279aa9153616cfeac7b174ab90f9',
          path: 'skills/improve'
        }
      },
      {
        name: 'docster',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/atinux/docster.git',
          ref: '9a59d9905e051dbb14943cb8dad07d4617aa678b'
        }
      },
      {
        name: 'effect-ts',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/Effect-TS/skills.git',
          ref: '155c50c911f9c99c294ef8a4461981c5bbe6453e',
          path: 'skills/effect-ts'
        },
        appliesTo: {
          dependencies: ['effect', '@effect/*']
        }
      },
      {
        name: 'postgres-drizzle',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/ccheney/robust-skills.git',
          ref: '0eea7b060d12e3520556a73b15fbfa79480987d1',
          path: 'skills/postgres-drizzle'
        },
        appliesTo: {
          dependencies: ['drizzle-orm']
        }
      },
      {
        name: 'building-restate-services',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/restatedev/skills.git',
          ref: '97488c982132f08bcb286b9d54f7d15afa00d5a9',
          path: 'plugins/restatedev/skills/building-restate-services'
        },
        appliesTo: {
          dependencies: ['@restatedev/*']
        }
      },
      {
        name: 'nuxt',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/antfu/skills.git',
          ref: '8886fe2d385d3644cbb47e46ae9cb1cf09307d3b',
          path: 'skills/nuxt'
        },
        appliesTo: {
          dependencies: ['nuxt']
        }
      },
      {
        name: 'vue',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/antfu/skills.git',
          ref: '8886fe2d385d3644cbb47e46ae9cb1cf09307d3b',
          path: 'skills/vue'
        },
        appliesTo: {
          dependencies: ['vue']
        }
      },
      {
        name: 'nuxt-ui',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/nuxt/ui.git',
          ref: '200b0bfb7a5666c870742f3f43c83cf09234aed9',
          path: 'skills/nuxt-ui'
        },
        appliesTo: {
          dependencies: ['@nuxt/ui']
        }
      },
      {
        name: 'frontend-design',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/anthropics/skills.git',
          ref: 'ca45fc496a3436251f191354091d557da31c15b5',
          path: 'skills/frontend-design'
        }
      },
      {
        name: 'kubernetes-specialist',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/jeffallan/claude-skills.git',
          ref: '143243cb2da0e52b02a766fa69c1ff77a71cc73c',
          path: 'skills/kubernetes-specialist'
        },
        appliesTo: {
          files: ['**/Chart.yaml', '**/kustomization.yaml', 'k8s/**/*.yaml']
        }
      },
      {
        name: 'gitlab-ci-patterns',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/wshobson/agents.git',
          ref: '0874a27b17a22e2b7c2e2bcd725768e0803cad06',
          path: 'plugins/cicd-automation/skills/gitlab-ci-patterns'
        },
        appliesTo: {
          files: ['.gitlab-ci.yml']
        }
      },
      {
        name: 'gitops-workflow',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/wshobson/agents.git',
          ref: '0874a27b17a22e2b7c2e2bcd725768e0803cad06',
          path: 'plugins/kubernetes-operations/skills/gitops-workflow'
        },
        appliesTo: {
          files: ['**/flux-system/**', '**/argocd/**/*.yaml']
        }
      },
      {
        name: 'terraform-style-guide',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/hashicorp/agent-skills.git',
          ref: 'bc6b14b77481c3cbfbb06a0166be7245ed45798c',
          path: 'plugins/terraform/skills/terraform-style-guide'
        },
        appliesTo: {
          files: ['**/*.tf']
        }
      },
      {
        name: 'connect-recommend',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/stripe/ai.git',
          ref: 'a00f53b41970d2926d2b072fb54d2222501651f7',
          path: 'providers/agent-plugins/plugin/skills/connect-recommend'
        }
      },
      {
        name: 'connect-required-verification-information',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/stripe/ai.git',
          ref: 'a00f53b41970d2926d2b072fb54d2222501651f7',
          path: 'providers/agent-plugins/plugin/skills/connect-required-verification-information'
        }
      },
      {
        name: 'metronome',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/stripe/ai.git',
          ref: 'a00f53b41970d2926d2b072fb54d2222501651f7',
          path: 'providers/agent-plugins/plugin/skills/metronome'
        }
      },
      {
        name: 'stripe-apps',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/stripe/ai.git',
          ref: 'a00f53b41970d2926d2b072fb54d2222501651f7',
          path: 'providers/agent-plugins/plugin/skills/stripe-apps'
        }
      },
      {
        name: 'stripe-best-practices',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/stripe/ai.git',
          ref: 'a00f53b41970d2926d2b072fb54d2222501651f7',
          path: 'providers/agent-plugins/plugin/skills/stripe-best-practices'
        },
        appliesTo: {
          dependencies: ['stripe', '@stripe/*']
        }
      },
      {
        name: 'stripe-directory',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/stripe/ai.git',
          ref: 'a00f53b41970d2926d2b072fb54d2222501651f7',
          path: 'providers/agent-plugins/plugin/skills/stripe-directory'
        }
      },
      {
        name: 'stripe-docs',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/stripe/ai.git',
          ref: 'a00f53b41970d2926d2b072fb54d2222501651f7',
          path: 'providers/agent-plugins/plugin/skills/stripe-docs'
        }
      },
      {
        name: 'stripe-pay',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/stripe/ai.git',
          ref: 'a00f53b41970d2926d2b072fb54d2222501651f7',
          path: 'providers/agent-plugins/plugin/skills/stripe-pay'
        }
      },
      {
        name: 'stripe-projects',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/stripe/ai.git',
          ref: 'a00f53b41970d2926d2b072fb54d2222501651f7',
          path: 'providers/agent-plugins/plugin/skills/stripe-projects'
        }
      },
      {
        name: 'upgrade-stripe',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/stripe/ai.git',
          ref: 'a00f53b41970d2926d2b072fb54d2222501651f7',
          path: 'providers/agent-plugins/plugin/skills/upgrade-stripe'
        }
      }
    ]
  }
})

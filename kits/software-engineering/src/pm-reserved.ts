import type { PmQuestionGrounds } from '@kitman-sh/sdk/loop'

/**
 * Who decides a Question that tags or deploys. `settings`: the PM where delivery is automatic, else a person.
 * `person`: a person always. `free`: the PM, as it starts nothing.
 */
type DecidedBy = 'settings' | 'person' | 'free'

type ReleaseQuestion = {
  readonly loop: string
  /** Its name, after the names of the Steps that ask it. */
  readonly name: RegExp
  readonly decidedBy: DecidedBy
  /** What answering it does, as the PM's reason says it. */
  readonly act: string
}

/** Every Question of Release, Release Set and Deploy, and the one Conductor starts a Release on. */
const releaseQuestions: readonly ReleaseQuestion[] = [
  { loop: 'release', name: /(^|\/)approve(#\d+)?\/ask(:\d+)?$/, decidedBy: 'settings', act: 'a release' },
  { loop: 'release', name: /(^|\/)approve(#\d+)?\/reject-why$/, decidedBy: 'free', act: 'why a release was rejected' },
  { loop: 'release', name: /(^|\/)approve(#\d+)?\/edit(:\d+)?$/, decidedBy: 'free', act: 'an edit of the notes' },
  { loop: 'release-set', name: /(^|\/)setApproved(#\d+)?\/ask$/, decidedBy: 'settings', act: 'a release' },
  { loop: 'conductor', name: /(^|\/)ship$/, decidedBy: 'settings', act: 'a release' },
  { loop: 'deploy', name: /(^|\/)promote:.+$/, decidedBy: 'settings', act: 'a promotion to the next Deploy Target' },
  {
    loop: 'deploy',
    name: /(^|\/)recover(#\d+)?\/ask:\d+$/,
    decidedBy: 'settings',
    act: 'what follows a failed deploy'
  },
  { loop: 'deploy', name: /(^|\/)take-away$/, decidedBy: 'person', act: 'a deploy that takes live work away' }
]

export const releaseQuestionOf = (loop: string, name: string) =>
  releaseQuestions.find(question => question.loop === loop && question.name.test(name))

type Settings = NonNullable<PmQuestionGrounds['deliverySettings']>[number]

const layerWords = {
  run: "the Run's",
  mission: "the Mission's",
  team: "the Team's",
  workspace: "the Workspace's"
} as const satisfies Record<Settings['releaseTrigger']['layer'], string>

const triggerWords = ({ releaseTrigger: { trigger, layer } }: Settings) =>
  `${layerWords[layer]} release trigger is ${trigger}`

/** The setting that keeps the work from being delivered automatically, or undefined when it is. */
const heldBy = (settings: Settings) => {
  const where = settings.repository === undefined ? '' : ` for ${settings.repository}`

  if (settings.delivery === undefined) return `Kitman could not read the delivery mode${where}`

  if (settings.delivery === 'gated') return `delivery is gated${where}`

  return settings.releaseTrigger.trigger === 'manual' ? `${triggerWords(settings)}${where}` : undefined
}

export type ReleaseDecision = { readonly by: 'pm' | 'person'; readonly because: string }

/**
 * Who decides the Question `name` a Run asks, and the setting that says so: the PM only when delivery is `auto` and the
 * release trigger is not `manual` for all the work, and never for a rollback, whose Deploy asks nothing about the live
 * work it takes away. Undefined for a Question that neither tags nor deploys.
 */
export const releaseDecisionOf = (
  { run, deliverySettings = [] }: PmQuestionGrounds,
  name: string
): ReleaseDecision | undefined => {
  const question = releaseQuestionOf(run.loop, name)

  if (question === undefined || question.decidedBy === 'free') return undefined

  if (question.decidedBy === 'person')
    return { by: 'person', because: `${question.act} is always a person's to decide` }

  if (run.rollback === true)
    return {
      by: 'person',
      because: `${question.act} is always a person's to decide in a rollback, which takes live work away`
    }

  const [first] = deliverySettings

  const held =
    first === undefined
      ? 'Kitman could not read the delivery settings'
      : deliverySettings.map(heldBy).find(because => because !== undefined)

  if (first === undefined || held !== undefined)
    return { by: 'person', because: `${question.act} is a person's to decide when ${held}` }

  return { by: 'pm', because: `delivery is auto and ${triggerWords(first)}` }
}

import type { PmQuestionGrounds } from '@kitman-sh/sdk/loop'

/**
 * Who decides a Question that tags or deploys. `settings`: the PM where delivery is automatic, else a person.
 * `person`: a person always. `free`: the PM, as it starts nothing.
 */
type DecidedBy = 'settings' | 'person' | 'free'

/** The act of a Mission's delivery grant that lets the PM decide the Question. */
type GrantedAct = 'tag' | 'deploy'

type ReleaseQuestion = {
  readonly loop: string
  /** Its name, after the names of the Steps that ask it. */
  readonly name: RegExp
  readonly decidedBy: DecidedBy
  /** What answering it does, as the PM's reason says it. */
  readonly act: string
  /** Left out when no delivery grant covers it. */
  readonly granted?: GrantedAct
}

const promotionName = /(?:^|\/)promote:(.+)$/

/** Every Question of Release, Release Set and Deploy, and the one Conductor starts a Release on. */
const releaseQuestions: readonly ReleaseQuestion[] = [
  {
    loop: 'release',
    name: /(^|\/)approve(#\d+)?\/ask(:\d+)?$/,
    decidedBy: 'settings',
    act: 'a release',
    granted: 'tag'
  },
  {
    loop: 'release',
    name: /(^|\/)publish(#\d+)?\/grant-fallback:.+$/,
    decidedBy: 'person',
    act: 'a tag no delivery grant covers'
  },
  {
    loop: 'release',
    name: /^grant-deploy-target$/,
    decidedBy: 'person',
    act: 'where to deploy when the delivery grant does not say'
  },
  { loop: 'release', name: /(^|\/)approve(#\d+)?\/reject-why$/, decidedBy: 'free', act: 'why a release was rejected' },
  { loop: 'release', name: /(^|\/)approve(#\d+)?\/edit(:\d+)?$/, decidedBy: 'free', act: 'an edit of the notes' },
  {
    loop: 'release-set',
    name: /(^|\/)setApproved(#\d+)?\/ask$/,
    decidedBy: 'settings',
    act: 'a release',
    granted: 'tag'
  },
  { loop: 'conductor', name: /(^|\/)ship$/, decidedBy: 'settings', act: 'a release', granted: 'tag' },
  {
    loop: 'deploy',
    name: promotionName,
    decidedBy: 'settings',
    act: 'a promotion to the next Deploy Target',
    granted: 'deploy'
  },
  {
    loop: 'deploy',
    name: /(^|\/)recover(#\d+)?\/ask:\d+$/,
    decidedBy: 'settings',
    act: 'what follows a failed deploy'
  },
  {
    loop: 'deploy',
    name: /(^|\/)run(#\d+)?\/grant-fallback:.+$/,
    decidedBy: 'person',
    act: 'a deploy no delivery grant covers'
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

type Grant = Pick<NonNullable<PmQuestionGrounds['deliveryGrant']>, 'ceiling' | 'deployTargets'>

/** How far the Mission's delivery grant goes, as the PM's prompt and reasons say it. */
export const grantWords = ({ ceiling, deployTargets }: Grant) =>
  `the Mission's delivery grant goes up to ${ceiling}${ceiling === 'deploy' ? `, to the Deploy Targets ${deployTargets.join(', ')}` : ''}`

/** Why the grant does not cover the act the Question `name` decides, or undefined when it does. */
const shortOf = (grant: Grant, granted: GrantedAct, name: string) => {
  if (granted === 'tag') return grant.ceiling === 'merge' ? `${grantWords(grant)}, not tag` : undefined

  const target = promotionName.exec(name)?.[1]

  return grant.ceiling === 'deploy' && target !== undefined && grant.deployTargets.includes(target)
    ? undefined
    : `the Mission's delivery grant does not cover ${target ?? 'its Deploy Target'}: ${grantWords(grant)}`
}

/** What lets the PM decide a Question that merges, tags or deploys, and why. */
export type Leave = { readonly under: 'settings' | 'grant'; readonly because: string }

export type ReleaseDecision = ({ readonly by: 'pm' } & Leave) | { readonly by: 'person'; readonly because: string }

/**
 * Who decides the Question `name` a Run asks, and why: the PM when delivery is `auto` and the release trigger is not
 * `manual` for all the work, or else when the Mission's delivery grant covers the act; never for a rollback, whose
 * Deploy asks nothing about the live work it takes away. Undefined for a Question that neither tags nor deploys.
 */
export const releaseDecisionOf = (
  { run, deliverySettings = [], deliveryGrant }: PmQuestionGrounds,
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

  if (first !== undefined && held === undefined)
    return { by: 'pm', under: 'settings', because: `delivery is auto and ${triggerWords(first)}` }

  const heldWords = `${question.act} is a person's to decide when ${held}`

  if (deliveryGrant === undefined) return { by: 'person', because: heldWords }

  if (question.granted === undefined) return { by: 'person', because: `${heldWords}, and no delivery grant covers it` }

  const short = shortOf(deliveryGrant, question.granted, name)

  return short === undefined
    ? { by: 'pm', under: 'grant', because: grantWords(deliveryGrant) }
    : { by: 'person', because: `${heldWords}, and ${short}` }
}

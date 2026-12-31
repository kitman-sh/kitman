import { defineLoop, type PmQuestionGrounds, type RecordedEvent, scriptedFailure, testLoop } from '@kitman-sh/sdk/loop'
import type { LoopOutline } from '@kitman/core/loop-outline'
import { describe, expect, it, setDefaultTimeout } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Schema from 'effect/Schema'
import { released } from './conductor'
import deploy from './deploy'
import { readKitOutlines } from './outlines.test-support'
import pmMission from './pm-mission'
import { releaseDecisionOf, releaseQuestionOf } from './pm-reserved'
import { workActionsOf, workLaunchesOf } from './pm-update.test-support'
import { approve } from './release'
import releaseSet from './release-set'

// Reading the outlines takes many times longer on a busy machine.
setDefaultTimeout(60_000)

const missionId = 'mission-1'

const sha = (char: string) => char.repeat(40)

const event = (sequence: number, type: string, data: RecordedEvent['data']): RecordedEvent => ({
  sequence,
  id: `${type}:${sequence}`,
  type,
  occurredAt: '2026-12-26T10:00:00.000Z',
  correlation: { missionId },
  data: { missionId, ...data }
})

type Settings = NonNullable<PmQuestionGrounds['deliverySettings']>[number]

const automatic: Settings = { delivery: 'auto', releaseTrigger: { trigger: 'merge', layer: 'mission' } }

const gated: Settings = { ...automatic, delivery: 'gated' }

const manual: Settings = { ...automatic, releaseTrigger: { trigger: 'manual', layer: 'team' } }

type Grant = NonNullable<PmQuestionGrounds['deliveryGrant']>

const grantUpTo = (ceiling: Grant['ceiling'], deployTargets: readonly string[] = []): Grant => ({
  id: 'grant-1',
  ceiling,
  deployTargets,
  grantedBy: 'user-1'
})

type Asked = {
  readonly loop: string
  readonly name: string
  readonly options: readonly string[]
  readonly recommended: string
  readonly rollback?: true
}

const groundsOf = (
  { loop, name, options, recommended, rollback }: Asked,
  deliverySettings: readonly Settings[] | undefined,
  deliveryGrant?: Grant
): PmQuestionGrounds => ({
  question: { id: 'question-1', prompt: 'Go on?', options, recommended },
  run: {
    id: 'run-1',
    loop,
    ...(rollback === undefined ? undefined : { rollback }),
    steps: [{ name, status: 'running' }]
  },
  mission: { id: missionId, name: 'Launch', releaseTrigger: 'merge' },
  ...(deliverySettings === undefined ? undefined : { deliverySettings }),
  ...(deliveryGrant === undefined ? undefined : { deliveryGrant })
})

/**
 * pm-mission given the first turn on a Question, its agent answering `answer`, under the settings it reads first and,
 * once its agent answered, `settled`, and under the delivery grants it reads then.
 */
const pmAskedOn = (
  asked: Asked,
  answer: string,
  settings: readonly Settings[] | undefined,
  settled: readonly Settings[] | undefined = settings,
  grants: { readonly first?: Grant; readonly settled?: Grant } = {}
) =>
  Effect.map(
    testLoop(pmMission, {
      input: { missionId },
      recordedEvents: [
        event(1, 'run.question_asked', {
          runId: 'run-1',
          loop: asked.loop,
          questionId: 'question-1',
          name: asked.name,
          humanOnly: false
        }),
        event(2, 'mission.completed', {})
      ],
      hostSteps: {
        'grounds:question-1': groundsOf(asked, settings, grants.first),
        'grounds_again:question-1': groundsOf(asked, settings, grants.first),
        'settings:question-1': groundsOf(asked, settled, grants.settled)
      },
      outputs: {
        'answer:question-1': {
          decision: {
            _tag: 'Answer',
            value: answer,
            reason: 'Its checks pass.',
            kind: 'routine',
            precedent: { mission: { missionId: 'mission-1', part: 'promise' } }
          }
        }
      }
    }),
    ran => {
      expect(Exit.isSuccess(ran.result)).toBe(true)

      const stepsOf = (kind: string) => ran.steps.filter(step => step.kind === kind).map(step => step.name)

      return {
        prompts: workLaunchesOf(ran.agentLaunches).map(launch => launch.prompt),
        answers: stepsOf('pm_answer').map(() => answer),
        handedOn: stepsOf('hand_on'),
        journaled: workActionsOf(ran.journal.activities)
          .filter(({ entry }) => entry.subject.type === 'question')
          // The why of a hand-on is in its fact.
          .map(({ entry: { kind, fact, reason } }) => ({
            kind,
            reason: fact?.kind === 'handed_on' && fact.to === 'person' ? fact.detail : reason
          }))
      }
    }
  )

const deployContext = {
  repository: {
    repoBinding: { id: 'repo-1', provider: 'gitlab', host: 'gitlab.com', owner: 'acme', name: 'app' },
    defaultBranch: 'main'
  },
  startedBy: { kind: 'person', userId: 'user-1', attended: false }
} as const

const production = {
  target: 'production',
  running: { tag: 'v1.3.2', revision: sha('a'), since: '2026-11-20T10:00:00.000Z' }
}

const hotfix = {
  id: 'cr-9',
  number: '9',
  title: 'Hotfix',
  url: 'https://code.example/acme/app/-/merge_requests/9',
  mergedAt: '2026-11-19T10:00:00.000Z',
  tasks: []
}

/** A Deploy whose target runs a ChangeRequest its tag lacks. */
const takingAway = (attended: boolean, answers: { readonly [step: string]: string } = {}) =>
  testLoop(deploy, {
    context: deployContext,
    attended,
    input: { tag: 'v1.4.0' },
    answers,
    hostSteps: { target: production, 'target:claimed': production },
    comparisons: {
      'guard/compare': {
        base: sha('a'),
        head: sha('b'),
        mergeBase: sha('c'),
        ahead: { commits: 0, changeRequests: [], unlinked: 0 },
        behind: { commits: 1, changeRequests: [hotfix], unlinked: 0 }
      }
    }
  })

/** A Deploy whose repository has no deploy command, and whose deploy Event never came. */
const unreported = (answers: { readonly [step: string]: string } = {}) =>
  testLoop(deploy, {
    context: deployContext,
    attended: true,
    input: { tag: 'v1.4.0' },
    answers,
    hostSteps: { target: { target: 'production' }, 'target:claimed': { target: 'production' } },
    commands: { 'run/command': { status: 'missing' } }
  })

const promoting = (answers: { readonly [step: string]: string } = {}) =>
  testLoop(deploy, {
    context: deployContext,
    attended: true,
    input: { tag: 'v1.4.0', target: 'production', promote: true },
    answers,
    activities: {
      deploy: {
        target: ({ target }) => Effect.succeed({ target, order: ['stage', 'production'] }),
        record: ({ target, tag, status }) =>
          Effect.succeed({ id: 'deploy-1', target, tag, status, deployedAt: '2026-11-21T10:00:00.000Z' })
      }
    },
    commands: Object.fromEntries(
      ['stage', 'production'].map(target => [
        `promote[${target}]/run/command`,
        {
          status: 'exited' as const,
          exitCode: 0,
          lastLine: 'kitman-deploy: deployed done',
          outputTail: 'kitman-deploy: deployed done',
          durationMs: 1000
        }
      ])
    )
  })

const deployedTo = (ran: Effect.Success<ReturnType<typeof promoting>>) =>
  ran.commandLaunches.map(launch => launch.env?.KITMAN_DEPLOY_TARGET)

/** Release's own `approve` Step, asked with nothing before it. */
const approving = () =>
  testLoop(
    defineLoop({
      id: 'release',
      version: '1.0.0',
      title: 'Release',
      input: Schema.Struct({}),
      output: Schema.Struct({}),
      agents: {},
      checkout: 'none',
      capabilities: ['ask'],
      run: () => Effect.as(approve({ tag: 'v1.4.0', notes: '- Saved carts', head: 'abc' }), {})
    }),
    { input: {}, attended: true, answers: { 'approve/ask': 'release' } }
  )

const settingApproved = () =>
  testLoop(releaseSet, {
    input: { repositories: [{ repoBindingId: 'repo-1' }] },
    attended: true,
    answers: { 'setApproved/ask': 'approve' },
    context: { releaseTrigger: { trigger: 'mission', layer: 'mission' } },
    children: {
      'setDrafted[repo-1]/release': {
        status: 'drafted',
        reason: 'Gated',
        drafted: {
          tag: 'v1.4.0',
          revision: 'abc',
          previousTag: null,
          changeRequests: [],
          unlinked: 0,
          title: 'Release v1.4.0',
          notes: '- Saved carts'
        }
      }
    }
  })

/** Conductor's own `released` Step, right after a merge. */
const shipping = (attended: boolean) =>
  testLoop(
    defineLoop({
      id: 'conductor',
      version: '1.0.0',
      title: 'Conductor',
      input: Schema.Struct({}),
      output: Schema.Struct({ status: Schema.String }),
      agents: {},
      checkout: 'none',
      capabilities: ['ask', 'call'],
      run: () =>
        Effect.map(
          released({
            charge: {
              changeRequestId: 'cr-1',
              target: 'main',
              hold: false,
              merge: true,
              maxCycles: 1,
              releaseWhen: { trigger: 'merge', layer: 'mission' }
            },
            at: {
              answered: [],
              reranHeads: [],
              ranOnRunner: [],
              leftToPerson: [],
              headFindings: [],
              outOfScopeFindings: [],
              unranAt: [],
              replies: 0,
              stalls: 0,
              reviewedHeads: [],
              reused: [],
              reuseTried: [],
              approvalOf: [],
              behind: false,
              syncedFor: [],
              blockerSynced: [],
              blockerRechecks: []
            },
            fixRounds: 0,
            revision: 'abc'
          }),
          ({ status }) => ({ status })
        )
    }),
    { input: {}, attended, answers: { 'released/ship': 'not_now' } }
  )

const releaseQuestions: readonly (Asked & {
  readonly what: string
  readonly asking: () => Effect.Effect<{
    readonly questions: readonly { readonly step: string; readonly default?: string; readonly humanOnly?: true }[]
  }>
  readonly default?: string
})[] = [
  {
    what: "Release's approval",
    loop: 'release',
    name: 'approve/ask',
    options: ['release', 'edit', 'reject'],
    recommended: 'release',
    asking: approving
  },
  {
    what: "Release Set's approval",
    loop: 'release-set',
    name: 'setApproved/ask',
    options: ['approve', 'reject'],
    recommended: 'approve',
    asking: settingApproved
  },
  {
    what: "Conductor's ship",
    loop: 'conductor',
    name: 'released/ship',
    options: ['release', 'not_now'],
    recommended: 'release',
    asking: () => shipping(true)
  },
  {
    what: "Deploy's take-away",
    loop: 'deploy',
    name: 'guard/take-away',
    options: ['deploy_anyway', 'dont_deploy'],
    recommended: 'dont_deploy',
    asking: () => takingAway(true, { 'guard/take-away': 'dont_deploy' })
  },
  {
    what: 'a promotion from stage to production',
    loop: 'deploy',
    name: 'promote:production',
    options: ['deploy', 'stop'],
    recommended: 'deploy',
    asking: () => promoting({ 'promote:production': 'deploy' })
  },
  {
    what: 'a failed deploy',
    loop: 'deploy',
    name: 'recover/ask:1',
    options: ['retry', 'rollback', 'leave'],
    recommended: 'retry',
    asking: () => unreported({ 'recover/ask:1': 'leave' })
  }
]

const cases = releaseQuestions.map(question => [question.what, question] as const)

const bySettings = cases.filter(([, question]) => question.name !== 'guard/take-away')

const takeAway = releaseQuestions.filter(question => question.name === 'guard/take-away')

const notAutomatic: readonly (readonly [string, readonly Settings[] | undefined, string])[] = [
  ['delivery is gated', [gated], 'delivery is gated'],
  ['delivery is auto with a manual release trigger', [manual], "the Team's release trigger is manual"],
  ['a Control Plane gives no settings', undefined, 'Kitman could not read the delivery settings'],
  ['no settings were found', [], 'Kitman could not read the delivery settings'],
  ['the Team is unknown', [{ releaseTrigger: automatic.releaseTrigger }], 'Kitman could not read the delivery mode'],
  [
    'one repository of a Release Set is gated',
    [automatic, { ...automatic, repository: 'acme/api' }, { ...gated, repository: 'acme/web' }],
    'delivery is gated for acme/web'
  ],
  [
    'one repository of a Release Set has a manual trigger',
    [automatic, { ...manual, repository: 'acme/web' }],
    "the Team's release trigger is manual for acme/web"
  ]
]

describe('a Question that tags or deploys', () => {
  it.each(bySettings)('is answered by the PM itself where delivery is automatic: %s', async (_, question) => {
    for (const answer of question.options) {
      const pm = await Effect.runPromise(pmAskedOn(question, answer, [automatic]))

      expect(pm.handedOn).toEqual([])
      expect(pm.answers).toEqual([answer])
      expect(pm.journaled).toEqual([
        {
          kind: 'answered',
          reason: "Answered, as delivery is auto and the Mission's release trigger is merge: Its checks pass."
        }
      ])
      expect(pm.prompts).toHaveLength(1)
      expect(pm.prompts[0]).toContain('it cannot be handed on')
      expect(pm.prompts[0]).not.toContain('Never answer one of those yourself')
    }
  })

  describe.each(notAutomatic)('when %s', (_, settings, setting) => {
    it.each(bySettings)('is handed on, whatever its agent answers, naming the setting: %s', async (__, question) => {
      for (const answer of question.options)
        expect(await Effect.runPromise(pmAskedOn(question, answer, settings))).toEqual({
          prompts: [],
          answers: [],
          handedOn: ['hand_on:question-1'],
          journaled: [{ kind: 'handed_on', reason: expect.stringContaining(`a person's to decide when ${setting}`) }]
        })
    })
  })

  it.each([
    ['automatic', [automatic]],
    ['gated', [gated]],
    ['manual', [manual]],
    ['unreadable', undefined]
  ] as const)('is handed on in every mode when it takes live work away: %s', async (_, settings) => {
    for (const question of takeAway)
      expect(await Effect.runPromise(pmAskedOn(question, 'Deploy anyway', settings))).toMatchObject({
        prompts: [],
        answers: [],
        handedOn: ['hand_on:question-1'],
        journaled: [{ kind: 'handed_on', reason: expect.stringContaining("always a person's to decide") }]
      })
  })

  it.each(cases.filter(([, { loop }]) => loop === 'deploy'))(
    'is handed on in every mode when a rollback asks it: %s',
    async (_, question) => {
      for (const settings of [[automatic], [gated], [manual], undefined])
        for (const answer of question.options)
          expect(await Effect.runPromise(pmAskedOn({ ...question, rollback: true }, answer, settings))).toMatchObject({
            prompts: [],
            answers: [],
            handedOn: ['hand_on:question-1'],
            journaled: [{ kind: 'handed_on', reason: expect.stringContaining("always a person's to decide") }]
          })
    }
  )

  describe('whose grounds an earlier version of the PM journaled, without settings', () => {
    const [promotion] = releaseQuestions.filter(question => question.name === 'promote:production')

    if (promotion === undefined) throw new Error('No promotion is listed')

    const movedPm = (again: PmQuestionGrounds | ReturnType<typeof scriptedFailure>) =>
      Effect.runPromise(
        testLoop(pmMission, {
          input: { missionId },
          recordedEvents: [
            event(1, 'run.question_asked', {
              runId: 'run-1',
              loop: promotion.loop,
              questionId: 'question-1',
              name: promotion.name,
              humanOnly: false
            }),
            event(2, 'mission.completed', {})
          ],
          hostSteps: {
            'grounds:question-1': groundsOf(promotion, undefined),
            'grounds_again:question-1': again,
            'settings:question-1': groundsOf(promotion, [automatic])
          },
          outputs: {
            'answer_again:question-1': {
              decision: {
                _tag: 'Answer',
                value: promotion.recommended,
                reason: 'Its checks pass.',
                kind: 'routine',
                precedent: { mission: { missionId: 'mission-1', part: 'promise' } }
              }
            }
          }
        })
      )

    it.each(['question_not_open', 'pm_turn_not_open'])('is left as it was decided: %s', async code => {
      const ran = await movedPm(scriptedFailure(`${code}: It is decided`, code))

      expect(Exit.isSuccess(ran.result)).toBe(true)
      expect(ran.steps.filter(step => ['hand_on', 'pm_answer', 'pass_turn'].includes(step.kind))).toEqual([])
      expect(workLaunchesOf(ran.agentLaunches)).toEqual([])
      expect(workActionsOf(ran.journal.activities).filter(({ entry }) => entry.subject.type === 'question')).toEqual([])
    })

    it('is decided by the settings read again while it is still open', async () => {
      const ran = await movedPm(groundsOf(promotion, [automatic]))

      expect(ran.steps.filter(step => step.kind === 'pm_answer').map(step => step.name)).toEqual(['decide:question-1'])
      expect(ran.steps.filter(step => step.kind === 'hand_on')).toEqual([])
    })
  })

  it.each([
    ['gated', gated, 'delivery is gated'],
    ['manual', manual, "the Team's release trigger is manual"]
  ] as const)('is handed on when delivery turns %s while the agent decides', async (_, settled, setting) => {
    for (const [, question] of bySettings) {
      const pm = await Effect.runPromise(pmAskedOn(question, question.recommended, [automatic], [settled]))

      expect(pm.answers).toEqual([])
      expect(pm.handedOn).toEqual(['hand_on:question-1'])
      expect(pm.journaled).toEqual([{ kind: 'handed_on', reason: expect.stringContaining(setting) }])
    }
  })

  describe("under the Mission's delivery grant", () => {
    const pmUnder = (
      asked: Asked,
      answer: string,
      first: Grant,
      {
        settings = [gated],
        settled = first
      }: {
        readonly settings?: readonly Settings[] | undefined
        readonly settled?: Grant | null
      } = {}
    ) =>
      Effect.runPromise(
        pmAskedOn(asked, answer, settings, settings, { first, ...(settled === null ? undefined : { settled }) })
      )

    const tagging = cases.filter(([, { loop }]) => loop !== 'deploy')

    const [promotion] = releaseQuestions.filter(question => question.name === 'promote:production')

    if (promotion === undefined) throw new Error('No promotion is listed')

    const handedOn = (reason: string) => ({
      prompts: [],
      answers: [],
      handedOn: ['hand_on:question-1'],
      journaled: [{ kind: 'handed_on', reason: expect.stringContaining(reason) }]
    })

    describe.each([
      ['tag', grantUpTo('tag'), "the Mission's delivery grant goes up to tag"],
      [
        'deploy',
        grantUpTo('deploy', ['staging']),
        "the Mission's delivery grant goes up to deploy, to the Deploy Targets staging"
      ]
    ] as const)('up to %s', (_, grant, words) => {
      it.each(tagging)('is answered by the PM itself, naming the grant: %s', async (__, question) => {
        for (const settings of [[gated], [manual]])
          for (const answer of question.options) {
            const pm = await pmUnder(question, answer, grant, { settings })

            expect(pm.handedOn).toEqual([])
            expect(pm.answers).toEqual([answer])
            expect(pm.journaled).toEqual([{ kind: 'answered', reason: `Answered, as ${words}: Its checks pass.` }])
            expect(pm.prompts).toHaveLength(1)
            expect(pm.prompts[0]).toContain(words)
            expect(pm.prompts[0]).toContain('it cannot be handed on')
            expect(pm.prompts[0]).not.toContain('Never answer one of those yourself')
            expect(pm.prompts[0]).not.toContain('automatic delivery')
          }
      })
    })

    it.each(tagging)('is handed on when it goes up to merge: %s', async (_, question) => {
      expect(await pmUnder(question, question.recommended, grantUpTo('merge'))).toEqual(
        handedOn("the Mission's delivery grant goes up to merge, not tag")
      )
    })

    it('is answered for a promotion to a Deploy Target it covers', async () => {
      const pm = await pmUnder(promotion, promotion.recommended, grantUpTo('deploy', ['staging', 'production']))
      const words = "the Mission's delivery grant goes up to deploy, to the Deploy Targets staging, production"

      expect(pm.answers).toEqual([promotion.recommended])
      expect(pm.handedOn).toEqual([])
      expect(pm.journaled).toEqual([{ kind: 'answered', reason: `Answered, as ${words}: Its checks pass.` }])
      expect(pm.prompts[0]).toContain(words)
    })

    it.each([
      ['staging alone', grantUpTo('deploy', ['staging'])],
      ['a target whose name only starts alike', grantUpTo('deploy', ['production-eu', 'eu/production'])],
      ['tags alone', grantUpTo('tag')],
      ['merges alone', grantUpTo('merge')]
    ] as const)('is handed on for a promotion to production when it covers %s', async (_, grant) => {
      expect(await pmUnder(promotion, promotion.recommended, grant)).toEqual(
        handedOn("the Mission's delivery grant does not cover production")
      )
    })

    const everything = grantUpTo('deploy', ['stage', 'production'])

    it.each(cases.filter(([, { name }]) => ['guard/take-away', 'recover/ask:1'].includes(name)))(
      'is handed on whatever it covers: %s',
      async (_, question) => {
        for (const settings of [[gated], [manual], undefined])
          for (const answer of question.options)
            expect(await pmUnder(question, answer, everything, { settings })).toEqual(handedOn("a person's to decide"))
      }
    )

    it.each(cases)('is handed on in a rollback, whatever it covers: %s', async (_, question) => {
      expect(await pmUnder({ ...question, rollback: true }, question.recommended, everything)).toEqual(
        handedOn("always a person's to decide")
      )
    })

    it.each([
      ['is gone', null],
      ['no longer reaches it', grantUpTo('merge')]
    ] as const)('is handed on when the grant %s once the agent decided', async (_, settled) => {
      for (const question of [promotion, ...tagging.map(([, tagged]) => tagged)]) {
        const pm = await pmUnder(question, question.recommended, everything, { settled })

        expect(pm.prompts).toHaveLength(1)
        expect(pm.answers).toEqual([])
        expect(pm.handedOn).toEqual(['hand_on:question-1'])
        expect(pm.journaled).toEqual([{ kind: 'handed_on', reason: expect.stringContaining('delivery is gated') }])
      }
    })

    it.each(bySettings)('changes nothing where delivery is automatic: %s', async (_, question) => {
      const pm = await pmUnder(question, question.recommended, grantUpTo('merge'), { settings: [automatic] })

      expect(pm.journaled).toEqual([
        {
          kind: 'answered',
          reason: "Answered, as delivery is auto and the Mission's release trigger is merge: Its checks pass."
        }
      ])
    })
  })

  it.each(cases)(
    'is asked by its Loop under that name, with its default and never humanOnly: %s',
    async (_, question) => {
      const { questions } = await Effect.runPromise(question.asking())

      expect(questions.map(asked => [asked.step, asked.default, asked.humanOnly])).toEqual([
        [question.name, question.default, undefined]
      ])
    }
  )

  it.each([
    ['gated', gated, ['stage']],
    ['auto with a manual trigger', manual, ['stage']],
    ['auto', automatic, ['stage', 'production']]
  ] as const)(
    'promotes from stage to production on the PM only as delivery allows: %s',
    async (_, settings, reached) => {
      const [promotion] = releaseQuestions.filter(question => question.name === 'promote:production')

      if (promotion === undefined) throw new Error('No promotion is listed')

      const pm = await Effect.runPromise(pmAskedOn(promotion, 'deploy', [settings]))
      const [answer] = pm.answers

      if (answer === undefined) {
        const waits = await Effect.runPromise(
          Effect.gen(function* () {
            const running = yield* Effect.forkChild(promoting({}))

            yield* Effect.sleep('20 millis')
            const polled = running.pollUnsafe()

            if (polled === undefined) yield* Fiber.interrupt(running)

            return polled === undefined
          })
        )

        expect(waits).toBe(true)
        expect(reached).toEqual(['stage'])

        return
      }

      const ran = await Effect.runPromise(promoting({ 'promote:production': answer }))

      expect(deployedTo(ran)).toEqual([...reached])
    }
  )

  it('waits on take-away and on ship when nobody answers', async () => {
    const waits = (effect: Effect.Effect<unknown, unknown>) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const running = yield* Effect.forkChild(effect)

          yield* Effect.sleep('20 millis')
          const polled = running.pollUnsafe()

          if (polled === undefined) yield* Fiber.interrupt(running)

          return polled === undefined
        })
      )

    expect(await waits(takingAway(false))).toBe(true)

    const merged = await Effect.runPromise(shipping(false))

    expect(merged.questions[0]?.decision?.unanswered).toEqual({ waits: true })
    expect(merged.childLaunches).toEqual([])
    expect(merged.result).toEqual(Exit.succeed({ status: 'merged' }))
  })
})

describe('releaseDecisionOf', () => {
  const decided = (loop: string, name: string) =>
    releaseDecisionOf(groundsOf({ loop, name, options: [], recommended: '' }, [gated]), name)?.by

  it.each([
    ['release', 'approve/ask:2'],
    ['release', 'approve#2/ask'],
    ['deploy', 'guard#2/take-away'],
    ['deploy', 'recover/ask:12'],
    ['deploy', 'promote:eu/production'],
    ['deploy', 'promote[eu/production]/guard/take-away'],
    ['deploy', 'promote[production]/recover/ask:1']
  ])('covers %s %s, asked again or for one target of a promotion', (loop, name) => {
    expect(decided(loop, name)).toBe('person')
  })

  it.each([
    ['promote:eu/production', 'pm'],
    ['promote[eu/production]/guard/take-away', 'person'],
    ['promote[eu/production]/recover/ask:1', 'person'],
    ['promote:production', 'person']
  ] as const)('decides %s by the whole name of its Deploy Target under a grant', (name, by) => {
    const grounds = groundsOf(
      { loop: 'deploy', name, options: [], recommended: '' },
      [gated],
      grantUpTo('deploy', ['eu/production'])
    )

    expect(releaseDecisionOf(grounds, name)?.by).toBe(by)
  })

  it.each([
    ['release', 'publish/grant-fallback:v1.4.0'],
    ['release', 'publish#2/grant-fallback:v1.4.0'],
    ['release', 'grant-deploy-target'],
    ['deploy', 'run/grant-fallback:production'],
    ['deploy', 'promote[production]/run/grant-fallback:production']
  ])('leaves %s %s to a person, however automatic delivery is and whatever a grant covers', (loop, name) => {
    const grounds = groundsOf(
      { loop, name, options: [], recommended: '' },
      [automatic],
      grantUpTo('deploy', ['production'])
    )

    expect(releaseDecisionOf(grounds, name)?.by).toBe('person')
  })

  it.each([
    ['release', 'approve/reject-why'],
    ['release', 'approve/edit:2'],
    ['conductor', 'released/release-gate-failed'],
    ['conductor', 'looked/merge'],
    ['build', 'approve/ask']
  ])('says nothing of %s %s, which tags and deploys nothing', (loop, name) => {
    expect(decided(loop, name)).toBeUndefined()
  })
})

const askingSteps: ReadonlySet<string> = new Set(['ask', 'openQuestion'])

/** The names a Loop's outline can ask Questions under, as written, each within the defined Steps that ask it. */
const questionsIn = (outline: LoopOutline, within = ''): string[] =>
  outline.flatMap(node => {
    switch (node.kind) {
      case 'step':
        return askingSteps.has(node.step) && node.defined !== true
          ? node.names.map(name => `${within}${name}`)
          : questionsIn(node.outline ?? [], node.defined === true ? `${within}${node.step}/` : within)
      case 'branch':
        return [...(node.nodes ?? []), ...node.paths.flatMap(path => path.nodes)].flatMap(inner =>
          questionsIn([inner], within)
        )
      case 'all':
      case 'first':
        return node.paths.flatMap(path => questionsIn(path.nodes, within))
      case 'repeat':
      case 'many':
        return questionsIn(node.nodes, within)
      default:
        return []
    }
  })

describe('every Question of a Loop that tags or deploys', () => {
  const outlines = readKitOutlines()

  it.each(['release', 'release-set', 'deploy'])('is classified by the rule, in %s', async loop => {
    const asked = [...new Set(questionsIn((await outlines).get(loop) ?? []))]
    const isClassified = (name: string) => releaseQuestionOf(loop, name.replaceAll(/\$\{\w+\}/g, '2')) !== undefined

    expect(asked.length).toBeGreaterThan(0)
    expect(asked.filter(name => !isClassified(name))).toEqual([])
  })
})

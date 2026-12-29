import { sdkSteps } from '@kitman-sh/sdk/build'
import { loopManifest } from '@kitman-sh/sdk/loop'
import type { RunGraphNode } from '@kitman/core'
import type { LoopOutline, OutlineNode } from '@kitman/core/loop-outline'
import { runOutline, type ReturnedRun, type RunOutlineNode } from '@kitman/core/run-outline'
import { describe, expect, it, setDefaultTimeout } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import path from 'node:path'
import { parseSync } from 'oxc-parser'
import deploy from './deploy'
import errand from './errand'
import firewatch from './firewatch'
import hillclimb from './hillclimb'
import { readKitOutlines } from './outlines.test-support'
import release from './release'
import sweep from './sweep'
import tidy from './tidy'

// A read takes many times longer by the clock on a busy machine; scripts/benchmark-outline.ts holds its cost.
setDefaultTimeout(60_000)

const nodesIn = (outline: LoopOutline, { intoSteps = true } = {}): OutlineNode[] =>
  outline.flatMap(node => {
    const within = (nodes: LoopOutline) => nodesIn(nodes, { intoSteps })

    switch (node.kind) {
      case 'branch':
        return [node, ...within(node.nodes ?? []), ...node.paths.flatMap(path => within(path.nodes))]
      case 'all':
      case 'first':
        return [node, ...node.paths.flatMap(path => within(path.nodes))]
      case 'repeat':
      case 'many':
      case 'phase':
        return [node, ...within(node.nodes)]
      case 'step':
        return intoSteps ? [node, ...within(node.outline ?? [])] : [node]
      default:
        return [node]
    }
  })

const outlines = readKitOutlines()

/** Where each Step and Child Run its `run` can ask for is written, once each. */
const stepsOf = (outline: LoopOutline) =>
  new Set(nodesIn(outline).flatMap(node => (node.kind === 'step' || node.kind === 'call' ? [node.at] : [])))

describe('the shipped Loops read for their outlines', () => {
  it('holds every Step each Loop can ask for, helpers in other files included', async () => {
    const read = await outlines

    expect(Object.fromEntries([...read].map(([id, outline]) => [id, stepsOf(outline).size]))).toEqual({
      backport: 7,
      build: 82,
      deploy: 24,
      errand: 19,
      'file-tasks': 2,
      firewatch: 11,
      hillclimb: 56,
      hindsight: 8,
      land: 9,
      'land-epic': 6,
      plan: 87,
      'mission-update': 6,
      pm: 64,
      'pm-mission': 115,
      release: 39,
      'release-set': 6,
      research: 8,
      review: 20,
      revert: 13,
      conductor: 189,
      sweep: 28,
      'talk-to-pm': 2,
      tidy: 18
    })
  })

  it('reaches every place the Kit asks a lent Step for by a written name', async () => {
    const reached = new Set([...(await outlines).values()].flatMap(outline => [...stepsOf(outline)]))

    const lent = new Set([
      'call',
      ...[...(await outlines).values()].flatMap(outline =>
        nodesIn(outline).flatMap(node => (node.kind === 'step' && node.defined !== true ? [node.step] : []))
      )
    ])

    const named: string[] = []

    for (const file of new Bun.Glob('src/*.ts').scanSync(path.resolve(import.meta.dir, '..'))) {
      if (file.endsWith('.test.ts')) continue
      const source = await Bun.file(path.resolve(import.meta.dir, '..', file)).text()
      const { program } = parseSync(file, source)

      const fromSdk = new Set(
        program.body.flatMap(statement =>
          statement.type === 'ImportDeclaration' && statement.source.value === '@kitman-sh/sdk/loop'
            ? statement.specifiers.flatMap(specifier =>
                lent.has(specifier.local.name) && specifier.local.name !== 'agent' ? [specifier.local.name] : []
              )
            : []
        )
      )

      const agents = new Set(
        program.body.flatMap(statement => {
          if (statement.type === 'ImportDeclaration')
            return statement.source.value === './agents'
              ? statement.specifiers.map(specifier => specifier.local.name)
              : []

          return statement.type === 'VariableDeclaration'
            ? statement.declarations.flatMap(({ id, init }) =>
                id.type === 'Identifier' &&
                init?.type === 'CallExpression' &&
                init.callee.type === 'Identifier' &&
                init.callee.name === 'agent'
                  ? [id.name]
                  : []
              )
            : []
        })
      )

      const pending: unknown[] = [program]

      for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
        if (Array.isArray(node)) {
          pending.push(...node)
          continue
        }

        if (!Predicate.isObject(node)) continue

        if (
          Predicate.hasProperty(node, 'type') &&
          node.type === 'CallExpression' &&
          Predicate.hasProperty(node, 'callee') &&
          Predicate.hasProperty(node, 'arguments') &&
          Predicate.isObject(node.callee) &&
          (Predicate.hasProperty(node.callee, 'name') && Predicate.isString(node.callee.name)
            ? fromSdk.has(node.callee.name) || agents.has(node.callee.name)
            : Predicate.hasProperty(node.callee, 'callee') &&
              Predicate.hasProperty(node.callee.callee, 'name') &&
              node.callee.callee.name === 'agent') &&
          Array.isArray(node.arguments) &&
          Predicate.hasProperty(node.arguments[0], 'type') &&
          ['Literal', 'TemplateLiteral', 'ConditionalExpression'].includes(String(node.arguments[0].type)) &&
          Predicate.hasProperty(node, 'start') &&
          Predicate.isNumber(node.start)
        )
          named.push(`${file}:${source.slice(0, node.start).split('\n').length}`)

        pending.push(...Object.values(node))
      }
    }

    expect(named.length).toBeGreaterThan(150)
    expect(named.filter(at => !reached.has(at))).toEqual([])
  })

  it("nests the outline of a Step the SDK defines, such as Conductor's level, in its node", async () => {
    const conductorLines = (await Bun.file(path.resolve(import.meta.dir, 'conductor.ts')).text()).split('\n')
    const calledAt = conductorLines.findIndex(line => line.includes('yield* level({')) + 1

    const level = nodesIn((await outlines).get('conductor') ?? []).find(
      node => node.kind === 'step' && node.step === 'level'
    )

    expect(level).toMatchObject({ kind: 'step', defined: true, at: `src/conductor.ts:${calledAt}` })
    expect(
      nodesIn(level?.kind === 'step' ? (level.outline ?? []) : []).flatMap(node =>
        node.kind === 'step' ? [node.step] : []
      )
    ).toEqual(['syncBase', 'approveChangeRequest'])
    // A Kit built against the bundled SDK reads level from the reader's index instead; both give one outline.
    expect(level?.kind === 'step' ? level.outline : undefined).toEqual(sdkSteps.level?.outline)
  })

  it('shows Review as its Steps in order, its seats as one node marked as many, and every end', async () => {
    const outline = (await outlines).get('review') ?? []

    const stepsIn = (nodes: LoopOutline) =>
      nodesIn(nodes, { intoSteps: false }).flatMap(node => (node.kind === 'step' ? [node.step] : []))

    expect(stepsIn(outline)).toEqual(['ranged', 'checked', 'seated', 'checked', 'seated', 'judged', 'followedUp'])

    const many = nodesIn(outline, { intoSteps: false }).flatMap(node => (node.kind === 'many' ? [node] : []))

    expect(many.map(node => [node.label, stepsIn(node.nodes)])).toEqual([
      ['Effect.forEach(seats)', ['seated']],
      ['Effect.forEach(seats)', ['seated']]
    ])
    expect(nodesIn(outline).filter(node => node.kind === 'runtime')).toEqual([])

    const endsOf = (step: string) =>
      nodesIn(outline).flatMap(node =>
        node.kind === 'step' && node.step === step
          ? nodesIn(node.outline ?? []).flatMap(end =>
              end.kind === 'end' ? [end.runtime === true ? 'run time' : (end.failure ?? end.statuses?.join(' | '))] : []
            )
          : []
      )

    expect(endsOf('ranged')).toEqual(['ReviewBaseUnpinned', 'ReviewTargetMissing', 'ReviewDiffEmpty', 'Ranged'])
    expect(endsOf('checked')).toEqual(['Checked', 'Checked'])
    // A seat ends with what its Agent answers, a SeatOutput, known only at run time.
    expect(endsOf('seated')).toEqual(['run time', 'run time'])
    expect(endsOf('judged')).toEqual(['Reviewed'])
    expect(endsOf('followedUp')).toEqual(['Posted', 'Posted', 'Done | Fixed', 'Done | Built', 'Done'])
    // A revision range ends with its review, and a ChangeRequest after its follow-up.
    expect(nodesIn(outline, { intoSteps: false }).filter(node => node.kind === 'end')).toHaveLength(2)
  })

  it('ends `rallied` in Build at each of its results', async () => {
    const rally = nodesIn((await outlines).get('build') ?? []).find(
      node => node.kind === 'step' && node.step === 'rallied'
    )

    const ends = nodesIn(rally?.kind === 'step' ? (rally.outline ?? []) : [], { intoSteps: false }).flatMap(node =>
      node.kind === 'end' ? (node.statuses ?? []) : []
    )

    expect(new Set(ends)).toEqual(new Set(['Settled', 'DisputeStands', 'FindingsReturned', 'RoundCap', 'Unchanged']))
  })

  it('shows Build as its Steps, its milestones and every way it ends', async () => {
    const outline = (await outlines).get('build') ?? []
    const own = nodesIn(outline, { intoSteps: false })

    expect(own.flatMap(node => (node.kind === 'step' && node.defined === true ? [node.step] : []))).toEqual([
      'deliverable',
      'blockersAwaited',
      'reproduced',
      'reproduced',
      'implemented',
      'implemented',
      'split-filed',
      'rallied',
      'currentCriteria',
      'reanswered',
      'rallied',
      'opened',
      'standing',
      'landed',
      'show-task'
    ])
    expect(own.flatMap(node => (node.kind === 'step' && node.step === 'writeBack' ? node.names : []))).toEqual([
      'write-back:started',
      'write-back:blocked',
      'write-back:failed'
    ])

    const ends = own.flatMap(node => (node.kind === 'end' ? [node] : []))

    expect(ends.flatMap(end => end.statuses ?? [])).toEqual([
      'nothing_to_do',
      'nothing_to_do',
      'left_open',
      'taken_over',
      'nothing_to_do',
      'landed'
    ])
    expect([...new Set(ends.flatMap(end => end.failure ?? []))]).toEqual([
      'BuildTargetMissing',
      'BuildOutcomeRefused',
      'BlockersConflict',
      'BuildBlocked'
    ])
    expect(ends.filter(end => end.statuses === undefined && end.failure === undefined && end.fails !== true)).toEqual(
      []
    )
  })

  it('shows Release as its nine Steps and every status it can end with, before a Run starts', async () => {
    const outline = (await outlines).get('release') ?? []
    const own = nodesIn(outline, { intoSteps: false })

    expect([
      ...new Set(own.flatMap(node => (node.kind === 'step' && node.defined === true ? [node.step] : [])))
    ]).toEqual(['ready', 'deploy', 'gate', 'cut', 'notes', 'adopt', 'approve', 'land', 'publish'])

    const statuses = new Set(own.flatMap(node => (node.kind === 'end' ? (node.statuses ?? []) : [])))

    expect(statuses).toEqual(
      new Set([
        'not_due',
        'gate_failed',
        'services_not_started',
        'deploy_not_ready',
        'version_taken',
        'nothing_to_release',
        'drafted',
        'rejected',
        'not_mergeable',
        'published',
        'already_released',
        'not_deployed',
        'rolled_back',
        'deploy_failed',
        'rollback_failed',
        'export_failed',
        'timed_out',
        'deployed'
      ])
    )
    expect(own.filter(node => node.kind === 'end' && node.runtime === true)).toEqual([])

    const endsOf = (step: string) =>
      new Set(
        own.flatMap(node =>
          node.kind === 'step' && node.step === step
            ? nodesIn(node.outline ?? [], { intoSteps: false }).flatMap(end =>
                end.kind === 'end' ? [...(end.statuses ?? []), ...(end.failure === undefined ? [] : [end.failure])] : []
              )
            : []
        )
      )

    expect(endsOf('land')).toEqual(new Set(['NothingToLand', 'NotLanded', 'Landed']))
    expect(endsOf('approve')).toEqual(new Set(['Approved', 'Rejected', 'Edit']))
    expect(endsOf('deploy')).toEqual(new Set(['Deployed', 'NotDeployed', 'DeployFailed']))
  })

  it('ends `reproduced`, `implemented` and `standing` in Build at each of their results', async () => {
    const endsOf = (step: string, outline: LoopOutline) => {
      const found = nodesIn(outline).find(node => node.kind === 'step' && node.step === step)

      return nodesIn(found?.kind === 'step' ? (found.outline ?? []) : [], { intoSteps: false }).flatMap(node =>
        node.kind === 'end' ? [...(node.statuses ?? []), ...(node.failure === undefined ? [] : [node.failure])] : []
      )
    }

    const outline = (await outlines).get('build') ?? []

    expect(new Set(endsOf('reproduced', outline))).toEqual(new Set(['Reproduced', 'BaseVerified', 'NotNeeded']))
    expect(new Set(endsOf('implemented', outline))).toEqual(new Set(['Implemented']))
    expect(new Set(endsOf('standing', outline))).toEqual(
      new Set(['TakenOver', 'Rebuilt', 'RebuildUnchanged', 'BuildBlocked'])
    )
  })

  it.each([
    { id: 'build', own: /^src\/(?:build|reproduced|implemented|standing|landed|rallied|opened)\.ts:/u },
    { id: 'sweep', own: /^src\/(?:sweep|opened)\.ts:/u },
    { id: 'hillclimb', own: /^src\/(?:hillclimb|rallied|opened)\.ts:/u },
    { id: 'conductor', own: /^src\/conductor\.ts:/u }
  ])('suffixes no Step name by hand in $id or the Steps it defines', async ({ id, own }) => {
    const names = nodesIn((await outlines).get(id) ?? []).flatMap(node =>
      (node.kind === 'step' || node.kind === 'call') && own.test(node.at) ? node.names : []
    )

    expect(names.length).toBeGreaterThan(10)
    expect(names.filter(name => /\$\{|:\d/u.test(name))).toEqual([])
  })

  it.each([
    { id: errand.id, reading: loopManifest(errand) },
    { id: firewatch.id, reading: loopManifest(firewatch) },
    { id: release.id, reading: loopManifest(release) },
    { id: deploy.id, reading: loopManifest(deploy) },
    { id: tidy.id, reading: loopManifest(tidy) },
    { id: sweep.id, reading: loopManifest(sweep) },
    { id: hillclimb.id, reading: loopManifest(hillclimb) }
  ])('ends $id at every status its Output can report', async ({ id, reading }) => {
    const outline = (await outlines).get(id) ?? []
    const manifest = await Effect.runPromise(reading)

    const ends = nodesIn(outline, { intoSteps: false }).filter(node => node.kind === 'end')
    const statuses = new Set(ends.flatMap(node => node.statuses ?? []))

    const reported = Schema.decodeUnknownSync(
      Schema.Struct({ properties: Schema.Struct({ status: Schema.Struct({ enum: Schema.Array(Schema.String) }) }) })
    )(manifest.output).properties.status.enum

    expect([...statuses].toSorted()).toEqual([...reported].toSorted())
  })

  it.each([
    { id: 'firewatch', own: /^src\/firewatch\.ts:/u },
    { id: 'research', own: /^src\/research\.ts:/u },
    { id: 'hindsight', own: /^src\/hindsight\.ts:/u },
    { id: 'mission-update', own: /^src\/mission-update\.ts:/u }
  ])('suffixes no Step name by hand in $id or the Steps it defines', async ({ id, own }) => {
    const names = nodesIn((await outlines).get(id) ?? []).flatMap(node =>
      (node.kind === 'step' || node.kind === 'call') && own.test(node.at) ? node.names : []
    )

    expect(names.length).toBeGreaterThan(3)
    expect(names.filter(name => name.includes(':'))).toEqual([])
  })

  it('shows Research visiting its Steps again for a second pass', async () => {
    const steps = nodesIn((await outlines).get('research') ?? [], { intoSteps: false }).flatMap(node =>
      node.kind === 'step' ? [node.step] : []
    )

    expect(steps.filter(name => name === 'researched')).toHaveLength(2)
    expect(steps.filter(name => name === 'researchReviewed')).toHaveLength(2)
  })

  it("shows Hindsight's proposals and fixes each as one node marked as many", async () => {
    const outline = (await outlines).get('hindsight') ?? []
    const many = nodesIn(outline, { intoSteps: false }).filter(node => node.kind === 'many')

    expect(many.map(node => node.nodes.flatMap(inner => (inner.kind === 'step' ? [inner.step] : [])))).toEqual([
      ['proposed'],
      ['improved']
    ])
  })

  it("shows Plan's four menu choices, each of its ticket Steps as a node marked as many, and every end", async () => {
    const outline = (await outlines).get('plan') ?? []
    const nodes = nodesIn(outline, { intoSteps: false })

    expect(
      nodes.flatMap(node =>
        node.kind === 'branch' ? node.paths.map(path => path.label).filter(label => label.startsWith('choice.')) : []
      )
    ).toEqual(['ImplementNow', 'FileAsTasks', 'Refine', 'Finish'].map(tag => `choice._tag is '${tag}'`))

    const choices = nodes.find(node => node.kind === 'branch' && node.paths.length === 4)

    expect(
      choices?.kind === 'branch'
        ? choices.paths.map(
            path => nodesIn(path.nodes, { intoSteps: false }).filter(node => node.kind === 'end').length
          )
        : undefined
    ).toEqual([1, 0, 0, 1])
    // File mode's refused Inputs, its NeedsDecision, a Run it cannot go on from, its ReviewNotConverging, file mode's
    // fields outside it and words missing; then implemented, finished and out of rounds, and failing once the held Tasks
    // are left for pickup.
    expect(nodes.filter(node => node.kind === 'end').map(node => node.fails === true)).toEqual([
      false,
      false,
      false,
      true,
      false,
      false,
      false,
      false,
      false,
      false,
      true
    ])

    const many = nodes
      .filter(node => node.kind === 'many')
      .map(({ nodes: each }) => [
        ...new Set(nodesIn(each, { intoSteps: false }).flatMap(node => (node.kind === 'step' ? [node.step] : [])))
      ])

    expect(many).toEqual([['ticketBuilt'], ['ticketBased'], ['integrationCaughtUp'], ['branchVerified']])
  })

  it('suffixes no Step of Plan by hand', async () => {
    const named = nodesIn((await outlines).get('plan') ?? []).flatMap(node =>
      node.kind === 'step' || node.kind === 'call' ? node.names : []
    )

    expect([...new Set(named.filter(name => name.includes('${')))]).toEqual(['deliver:${repoBindingId}'])
  })
})

/** A Run's journal, a Step a minute: a Step of `kind` by its name, or an Activity by its whole name. */
const journal = (...steps: readonly (readonly [RunGraphNode['kind'], string, 'failed'?])[]): RunGraphNode[] =>
  steps.map(([kind, name, failed], minute) => {
    const at = new Date(Date.UTC(2026, 10, 24, 10, minute)).toISOString()

    return {
      id: `${kind}/${name}`,
      kind,
      name,
      status: failed ?? 'succeeded',
      startedAt: at,
      endedAt: at,
      attempts: []
    }
  })

const drawnOf = async (
  loop: string,
  steps: RunGraphNode[],
  run: ReturnedRun = { status: 'running', output: null },
  failures: ReadonlySet<string> = new Set()
) => {
  const outline = (await outlines).get(loop)

  if (outline === undefined) throw new Error(`${loop} has no outline`)

  return runOutline(outline, steps, run, [], failures)
}

/** Each branch side taken, each repeat's count, where each Step is drawn, and the ends reached. */
const reachedIn = (nodes: readonly RunOutlineNode[]) => {
  const taken: string[] = []
  const counts: string[] = []
  const places: string[] = []
  const ends: string[] = []

  const read = (inner: readonly RunOutlineNode[]): void => {
    for (const node of inner) {
      for (const step of node.steps ?? []) places.push(`${step} ${node.at}`)

      if (node.kind === 'end' && (node.state === 'succeeded' || node.state === 'failed')) ends.push(node.label)

      if (node.kind === 'repeat' && node.visits !== undefined) counts.push(`${node.label} ${node.visits.length}`)
      read(node.tried ?? [])

      for (const path of node.paths ?? []) {
        if (path.taken) taken.push(path.label)
        read(path.nodes)
      }

      read(node.nodes ?? [])
    }
  }

  read(nodes)

  return { taken, counts, places, ends }
}

describe("a Run's journal laid over the shipped Loops", () => {
  const proved = [
    ['check', 'gate/verify'],
    ['activity', 'step/gate'],
    ['activity', 'claim/cut/repository'],
    ['activity', 'versions/cut/version'],
    ['activity', 'step/cut'],
    ['agent', 'notes/draft'],
    ['activity', 'step/notes']
  ] as const

  it('draws `notes` again inside the approval repeat for each edit, and lands only once approved', async () => {
    const once = reachedIn(
      await drawnOf('release', journal(...proved, ['question', 'approve/ask'], ['activity', 'step/approve']))
    )

    const edited = reachedIn(
      await drawnOf(
        'release',
        journal(
          ...proved,
          ['question', 'approve/ask'],
          ['question', 'approve/edit'],
          ['activity', 'step/approve'],
          ['agent', 'notes#2/draft'],
          ['activity', 'step/notes#2'],
          ['question', 'approve#2/ask'],
          ['activity', 'step/approve#2'],
          ['activity', 'artifact/release-notes'],
          ['activity', 'call/land/land'],
          ['activity', 'step/land']
        )
      )
    )

    expect(once.counts).toContain('repeat for (; ; ) 1')
    expect(edited.counts).toContain('repeat for (; ; ) 2')
    expect(edited.taken).toContain('lands !== undefined')
    expect(once.taken).not.toContain('lands !== undefined')
  })

  /** One look of Conductor that reads a green head and waits for it to be mergeable and approved. */
  const look = (visit: string) =>
    [
      ['activity', `pipeline_status/${visit}/pipeline`],
      ['activity', `review_threads/${visit}/answered/threads`],
      ['activity', `step/${visit}/answered`],
      ['wait', `${visit}/mergeable`],
      ['wait', `${visit}/approved`]
    ] as const

  it('draws the review of a Conductor look where the look had got to, and counts its looks', async () => {
    const first = [
      ...look('looked'),
      ['activity', 'let_go/looked/headReviewed/pass-turn'],
      ['child', 'looked/headReviewed/approved/review'],
      ['activity', 'approve_change_request/looked/headReviewed/approved/approve'],
      ['activity', 'step/looked/headReviewed/approved'],
      ['activity', 'step/looked/headReviewed']
    ] as const

    const looksOf = ({ counts }: ReturnType<typeof reachedIn>) =>
      counts.filter(count => count.startsWith('repeat for (let cycle'))

    const reviewed = reachedIn(await drawnOf('conductor', journal(...first)))
    const asked = reachedIn(await drawnOf('conductor', journal(...first, ['question', 'looked/merge'])))

    const next = reachedIn(
      await drawnOf(
        'conductor',
        journal(
          ...first,
          ['activity', 'step/looked'],
          ['activity', 'step/roundAllowed'],
          ['agent', 'headFixed/head-fix'],
          ['activity', 'step/headFixed'],
          ...look('looked#2')
        )
      )
    )

    expect(reviewed.taken).toContain(
      '!reviewedHere && kitmanApproval === undefined && latestPipeline.approved !== head'
    )
    expect(looksOf(reviewed)).toEqual(['repeat for (let cycle = 1; ; cycle++) 1'])
    expect(asked.taken).toEqual([...reviewed.taken, 'else'])
    expect(looksOf(asked)).toEqual(['repeat for (let cycle = 1; ; cycle++) 1'])
    expect(looksOf(next)).toEqual(['repeat for (let cycle = 1; ; cycle++) 2'])
  })

  it("shows Conductor's looks, rounds, hand-back, merge and release as Steps before it starts, and every end", async () => {
    const outline = (await outlines).get('conductor') ?? []

    const defined = (nodes: LoopOutline) =>
      nodesIn(nodes, { intoSteps: false }).flatMap(node =>
        node.kind === 'step' && node.defined === true ? [node.step] : []
      )

    expect(defined(outline)).toEqual([
      'stopLeftToPerson',
      'stopAsked',
      'looked',
      'failureRechecked',
      'stopLeftToPerson',
      'roundAllowed',
      'handedBack',
      'headFixed',
      'ciFixAimed',
      'ciFixed',
      'ciFixOverran',
      'waitedOut',
      'reran',
      'backported',
      'epicLanded',
      'released'
    ])
    expect(outline.filter(node => node.kind === 'repeat').map(node => node.label)).toEqual([
      'for (let cycle = 1; ; cycle++)'
    ])

    const looked = nodesIn(outline).find(node => node.kind === 'step' && node.step === 'looked')
    const inLook = looked?.kind === 'step' ? (looked.outline ?? []) : []

    expect(new Set(defined(inLook))).toEqual(
      new Set([
        'stopLeftToPerson',
        'pushShown',
        'pushSeen',
        'reviewReused',
        'green',
        'filesReviewed',
        'headReviewed',
        'blockerRechecked',
        'caughtUp',
        'runnerStopped',
        'targetChecked',
        'failureRechecked',
        'waitedOut',
        'answered',
        'forgeRechecked',
        'heldReady',
        'targetWatched',
        'mergedOnTurn'
      ])
    )

    // Each way the Run ends: every status a look stops with, a merge that goes no further, or its Release's.
    expect(
      nodesIn(outline, { intoSteps: false }).flatMap(node =>
        node.kind === 'end' ? [node.runtime === true ? 'run time' : node.statuses?.join(' | ')] : []
      )
    ).toEqual(['handed_back | ready | merged | needs_you', 'merged', 'merged', 'merged', 'merged', 'run time'])
  })

  it('draws the ci-fix a Run took, and the head-fix and hand-back it did not', async () => {
    const drawn = await drawnOf(
      'conductor',
      journal(
        ['activity', 'pipeline_status/looked/pipeline'],
        ['activity', 'step/looked/targetChecked'],
        ['activity', 'let_go/looked/pass-turn'],
        ['activity', 'step/looked'],
        ['activity', 'step/roundAllowed'],
        ['agent', 'ciFixed/ci-fix'],
        ['activity', 'step/ciFixed']
      )
    )

    const statesOf = (nodes: readonly RunOutlineNode[], step: string): string[] =>
      nodes.flatMap(node => [
        ...(node.kind === 'step' && node.label === `step ${step}` ? [node.state] : []),
        ...statesOf(
          [...(node.tried ?? []), ...(node.paths ?? []).flatMap(path => path.nodes), ...(node.nodes ?? [])],
          step
        )
      ])

    expect(statesOf(drawn, 'ciFixed')).toEqual(['succeeded'])

    for (const untaken of ['headFixed', 'handedBack'])
      expect(new Set(statesOf(drawn, untaken))).toEqual(new Set(['not_taken']))
  })

  it('goes on from a Plan Step that failed into the handler that releases its Tasks', async () => {
    const failed = reachedIn(
      await drawnOf(
        'plan',
        journal(
          ['agent', 'drafted/plan'],
          ['agent', 'drafted/plan-review'],
          ['agent', 'drafted/criteria-check'],
          ['activity', 'artifact/drafted/spec'],
          ['activity', 'artifact/drafted/tickets'],
          ['activity', 'artifact/drafted/document'],
          ['activity', 'step/drafted'],
          ['question', 'planReviewed[1]/review'],
          ['activity', 'step/planReviewed[1]'],
          ['question', 'chosen/next'],
          ['activity', 'step/chosen'],
          ['activity', 'create_tasks/filed/file-tasks'],
          ['activity', 'step/filed'],
          ['question', 'chosen#2/next'],
          ['activity', 'step/chosen#2'],
          ['question', 'refined/refine'],
          ['agent', 'refined/refine-plan', 'failed'],
          ['activity', 'step/refined', 'failed'],
          ['activity', 'create_tasks/leftForPickup/release-tasks'],
          ['activity', 'step/leftForPickup']
        ),
        { status: 'failed', output: null },
        new Set(['agent/refined/refine-plan', 'activity/step/refined'])
      )
    )

    expect(failed.taken).toContain('any failure')
    expect(failed.ends.filter(end => end.startsWith('end failing'))).toEqual(['end failing, decided at run time'])
  })

  it('marks the end of a Release whose gate came out red, or that left out of a helper', async () => {
    const endsOf = async (steps: RunGraphNode[], status: string) =>
      reachedIn(await drawnOf('release', steps, { status: 'completed', output: { status } })).ends

    const red = journal(
      ['check', 'gate/verify', 'failed'],
      ['check', 'gate/retry', 'failed'],
      ['activity', 'artifact/gate/code-failure'],
      ['activity', 'step/gate', 'failed']
    )

    const gated = [
      ['check', 'gate/verify'],
      ['activity', 'step/gate']
    ] as const

    // The gate Step ends GateFailed, which the Release ends as gate_failed.
    expect(await endsOf(red, 'gate_failed')).toEqual(['end failing GateFailed', 'end gate_failed'])

    // Release ends each way `cut` cuts no version in one helper, which the outline names together.
    for (const [status, read] of [['version_taken', [['activity', 'versions/cut/version']]]] as const)
      expect(
        await endsOf(
          journal(...gated, ['activity', 'claim/repository'], ...read, ['activity', 'step/cut', 'failed']),
          status
        )
      ).toEqual(expect.arrayContaining(['end Gated', 'end version_taken | nothing_to_release | already_released']))
  })

  it('marks the end of a Conductor that left with Steps still ahead', async () => {
    const left = (status: string, ...after: readonly (readonly [RunGraphNode['kind'], string])[]) =>
      drawnOf('conductor', journal(...look('looked'), ...after), { status: 'completed', output: { status } })

    const merged = [
      ['question', 'looked/merge'],
      ['activity', 'claim/looked/mergedOnTurn/turn'],
      ['activity', 'merge_change_request/looked/mergedOnTurn/landed/merge'],
      ['activity', 'step/looked/mergedOnTurn/landed'],
      ['activity', 'let_go/looked/mergedOnTurn/pass-turn'],
      ['activity', 'step/looked/mergedOnTurn'],
      ['activity', 'step/looked']
    ] as const

    // Every status a look stops with is named before the Run starts; a merge's Release decides its own.
    const stopped = 'end handed_back | ready | merged | needs_you'

    expect(reachedIn(await left('ready')).ends.at(-1)).toBe(stopped)
    expect(reachedIn(await left('merged', ...merged)).ends.slice(-2)).toEqual(['end decided at run time', stopped])
  })

  it('takes no handler in silence for a Conductor wait that timed out, as one around it can have', async () => {
    for (const timedOut of [
      [['wait', 'looked/mergeable', 'failed']],
      [
        ['wait', 'looked/mergeable'],
        ['wait', 'looked/approved', 'failed']
      ]
    ] as const) {
      const drawn = await drawnOf(
        'conductor',
        journal(...look('looked').slice(0, 3), ...timedOut),
        { status: 'completed', output: { status: 'needs_you' } },
        new Set([`wait/${timedOut.at(-1)?.[1]}`])
      )

      expect(reachedIn(drawn).taken).not.toContain('some failures')
    }
  })

  it('draws the turn a held Conductor takes to catch up right before its catch-up', async () => {
    const places = (nodes: readonly RunOutlineNode[]): (readonly [string, string])[] =>
      nodes.flatMap(node => [
        ...(node.steps ?? []).map(step => [step, node.at ?? ''] as const),
        ...places([...(node.tried ?? []), ...(node.paths ?? []).flatMap(path => path.nodes), ...(node.nodes ?? [])])
      ])

    const outline = await drawnOf(
      'conductor',
      journal(
        ...look('looked').slice(0, 4),
        ['activity', 'claim/looked/caughtUp/turn'],
        ['activity', 'sync/looked/caughtUp/level/sync'],
        ['activity', 'step/looked/caughtUp/level'],
        ['activity', 'let_go/looked/caughtUp/pass-turn'],
        ['wait', 'looked/caughtUp/pushed'],
        ['activity', 'step/looked/caughtUp']
      )
    )

    expect(
      places(outline)
        .map(([step]) => step)
        .filter(step => step.includes('/looked/caughtUp/'))
    ).toEqual([
      'activity/claim/looked/caughtUp/turn',
      'activity/step/looked/caughtUp/level',
      'activity/sync/looked/caughtUp/level/sync',
      'activity/let_go/looked/caughtUp/pass-turn',
      'wait/looked/caughtUp/pushed'
    ])
  })

  it('marks the end of a Build whose write-back failed, which it goes on past', async () => {
    const failed = { status: 'failed', output: null } as const
    const started = [['activity', 'write_back/write-back:started']] as const

    const blocked = await drawnOf(
      'build',
      journal(
        ...started,
        ['agent', 'implement'],
        ['activity', 'sync/sync:1'],
        ['check', 'verify:1'],
        ['child', 'review:1'],
        ['activity', 'change_request/change-request'],
        ['activity', 'write_back/write-back'],
        ['question', 'unsettled'],
        ['activity', 'write_back/write-back:blocked', 'failed']
      ),
      failed,
      new Set(['activity/write_back/write-back:blocked'])
    )

    const unwritten = await drawnOf(
      'build',
      journal(...started, ['agent', 'implement', 'failed'], ['activity', 'write_back/write-back:failed', 'failed']),
      failed,
      new Set(['agent/implement', 'activity/write_back/write-back:failed'])
    )

    expect(reachedIn(blocked).ends).toEqual(['end failing BuildBlocked'])
    expect(reachedIn(blocked).taken).not.toContain('any failure')
    expect(reachedIn(unwritten).ends).toEqual(['end failing, decided at run time'])
    expect(reachedIn(unwritten).taken).toContain('any failure')
  })

  it('goes into no handler of a Step a Run whose own code failed did not reach', async () => {
    const failed = { status: 'failed', output: null } as const

    const planned = reachedIn(
      await drawnOf(
        'plan',
        journal(
          ['agent', 'plan'],
          ['agent', 'criteria-check:1'],
          ['activity', 'artifact/spec'],
          ['activity', 'artifact/tickets'],
          ['activity', 'artifact/document'],
          ['question', 'review:1'],
          ['question', 'next:1']
        ),
        failed
      )
    )

    const released = reachedIn(
      await drawnOf(
        'release',
        journal(
          ['check', 'gate/verify'],
          ['activity', 'step/gate'],
          ['activity', 'step/cut'],
          ['agent', 'notes/draft'],
          ['activity', 'step/notes'],
          ['question', 'approve/ask'],
          ['activity', 'step/approve'],
          ['activity', 'artifact/release-notes'],
          ['activity', 'claim/deploy-target'],
          ['activity', 'release/publish/tag', 'failed'],
          ['activity', 'step/publish', 'failed'],
          ['activity', 'versions/version:tag:2']
        ),
        failed,
        new Set(['activity/release/publish/tag'])
      )
    )

    expect(planned.taken).not.toContain('StepFailed')
    const taggedFirst = released.taken.filter(label => label === 'StepFailed')

    expect(taggedFirst).toHaveLength(1)
    // Its Steps' own results are drawn, but no status a Release ends with.
    expect(released.ends.filter(end => !/^end (failing )?[A-Z]/u.test(end))).toEqual([])
  })

  it("draws a Hillclimb's and a Sweep's report on the side the Run left on", async () => {
    const climbed = reachedIn(
      await drawnOf(
        'hillclimb',
        journal(
          ['activity', 'step/discovered'],
          ['activity', 'step/harnessed'],
          ['activity', 'step/climbed'],
          ['activity', 'step/climbed#2'],
          ['activity', 'step/measured'],
          ['activity', 'artifact/report']
        )
      )
    )

    const swept = reachedIn(
      await drawnOf(
        'sweep',
        journal(
          ['activity', 'step/listed'],
          ['activity', 'step/assessed'],
          ['activity', 'step/batched'],
          ['activity', 'artifact/report']
        )
      )
    )

    expect(climbed.taken).toContain("first._tag !== 'Improved'")
    expect(climbed.taken).not.toContain("harness._tag === 'TooNoisy'")
    expect(swept.taken).toEqual(['batch.length === 0', "made._tag === 'NothingLeft'"])
  })
})

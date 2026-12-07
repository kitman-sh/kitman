import { describe, expect, it } from '@effect/vitest'
import type { BugEvidence } from '@kitman/core/bug-evidence'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import { hmacSha256 } from '@kitman/core/crypto'
import { afterEach, vi } from 'vitest'
import type { ActorContext } from '../auth/actor-context'
import {
  type FiledFeedback,
  type KitmanFeedbackDeps,
  previewFeedback,
  sendFeedback,
  sendFeedbackBug
} from './kitman-feedback.service'

const runId = '01a24bdb-0dcb-7686-9a3a-1326da9e0995'

const evidence: BugEvidence = {
  kitmanVersion: '0.12.3',
  failures: [{ runId, stepKind: 'agent', harnessKind: 'codex', errorClass: 'unknown' }]
}

const ada: ActorContext = { actorType: 'human', actorId: 'ada', userId: 'ada' }

const bob: ActorContext = { actorType: 'human', actorId: 'bob', userId: 'bob' }

const agent: ActorContext = { actorType: 'agent', actorId: 'agent-1', agentId: 'agent-1' }

const setup = (overrides: Partial<KitmanFeedbackDeps> = {}) => {
  const filed: FiledFeedback[] = []
  const evidenceAsked: (readonly string[])[] = []

  const deps: KitmanFeedbackDeps = {
    requireWorkspaceMember: () => Effect.void,
    hosting: 'cloud',
    kitmanVersion: '0.12.3',
    tokenSecret: 'test-secret',
    configured: true,
    evidence: (_actor, input) => Effect.sync(() => (evidenceAsked.push(input.runIds), evidence)),
    agentMaySendBug: () => Effect.succeed(true),
    file: feedback => Effect.sync(() => (filed.push(feedback), { id: `feedback-${filed.length}` })),
    readableDraft: () => Effect.undefined,
    claimDraft: () => Effect.succeed(true),
    releaseDraft: () => Effect.void,
    draftSent: () => Effect.void,
    filedAs: () => Effect.undefined,
    ...overrides
  }

  return { deps, filed, evidenceAsked }
}

/** A token's body with its text replaced, as someone editing it after the preview would. */
const withText = (token: string, text: string) => {
  // SAFETY: the token's body is the JSON a preview signed.
  const body = decodeJsonStringSync(Buffer.from(token.split('.')[0] ?? '', 'base64url').toString('utf8')) as {
    payload: { text: string }
  }

  return Buffer.from(encodeJsonStringSync({ ...body, payload: { ...body.payload, text } })).toString('base64url')
}

const messageOf = <A>(effect: Effect.Effect<A, Error>) => Effect.map(Effect.flip(effect), error => error.message)

const fetchSpy = vi.fn<() => Promise<Response>>(() => Promise.reject(new Error('Feedback never fetches')))

afterEach(() => {
  vi.unstubAllGlobals()
  fetchSpy.mockClear()
})

describe('Kitman Feedback preview', () => {
  it.effect("returns exactly a person's bug with its chosen evidence, and a link stays text, never fetched", () =>
    Effect.gen(function* () {
      vi.stubGlobal('fetch', fetchSpy)
      const { deps, evidenceAsked } = setup()
      const text = 'Sync hangs.\nSee https://gitlab.example/acme/repo/-/issues/7 for the log.'

      const { payload, previewToken } = yield* previewFeedback(deps, ada, 'ws-1', {
        kind: 'bug',
        text,
        runIds: [runId]
      })

      expect(payload).toStrictEqual({ kind: 'bug', text, evidence, kitmanVersion: '0.12.3', hosting: 'cloud' })
      expect(Object.keys(payload)).toEqual(['kind', 'text', 'evidence', 'kitmanVersion', 'hosting'])
      expect(evidenceAsked).toEqual([[runId]])
      expect(previewToken).not.toBe('')
      expect(fetchSpy).not.toHaveBeenCalled()
    })
  )

  it.effect('adds no evidence without runIds', () =>
    Effect.gen(function* () {
      const { deps, evidenceAsked } = setup()
      const { payload } = yield* previewFeedback(deps, ada, 'ws-1', { kind: 'idea', text: 'Dark mode' })

      expect(payload).toStrictEqual({ kind: 'idea', text: 'Dark mode', kitmanVersion: '0.12.3', hosting: 'cloud' })
      expect(evidenceAsked).toEqual([])
    })
  )

  it.effect("refuses a credential at preview, naming its line, and passes a Task title or a Secret's name", () =>
    Effect.gen(function* () {
      const { deps } = setup()
      const value = 'glpat-' + 'Zx81Qw93Er27Ty64Ui05'

      const message = yield* messageOf(
        previewFeedback(deps, ada, 'ws-1', { kind: 'bug', text: `first\nsecond\nmy token ${value}` })
      )

      expect(message).toBe('Line 3 holds what looks like a credential; remove it before sending')
      expect(message).not.toContain(value)

      const quoted = 'Task "KIT-42 Deploy fails" reads the Secret DEPLOY_TOKEN and stops'
      const { payload } = yield* previewFeedback(deps, ada, 'ws-1', { kind: 'bug', text: quoted })

      expect(payload.text).toBe(quoted)
    })
  )

  it.effect('refuses an agent: a bug goes through sendBug, an idea never', () =>
    Effect.gen(function* () {
      const { deps } = setup()

      expect(yield* messageOf(previewFeedback(deps, agent, 'ws-1', { kind: 'idea', text: 'x' }))).toBe(
        'Agents do not send ideas; draft one for a person'
      )
      expect(yield* messageOf(previewFeedback(deps, agent, 'ws-1', { kind: 'bug', text: 'x' }))).toContain(
        'evidence only'
      )
    })
  )
})

describe('Kitman Feedback send', () => {
  it.effect('files exactly the previewed payload once, by its token', () =>
    Effect.gen(function* () {
      const { deps, filed } = setup()
      const preview = yield* previewFeedback(deps, ada, 'ws-1', { kind: 'idea', text: 'Dark mode' })

      expect(yield* sendFeedback(deps, ada, 'ws-1', preview)).toEqual({
        id: 'feedback-1',
        kind: 'idea',
        status: 'received'
      })

      expect(filed).toMatchObject([
        { payload: preview.payload, workspaceId: 'ws-1', sender: { type: 'person', id: 'ada' } }
      ])
    })
  )

  it.effect('files the same text previewed again as new Feedback', () =>
    Effect.gen(function* () {
      const { deps, filed } = setup()
      const first = yield* previewFeedback(deps, ada, 'ws-1', { kind: 'idea', text: 'Dark mode' })
      const again = yield* previewFeedback(deps, ada, 'ws-1', { kind: 'idea', text: 'Dark mode' })

      expect(again.previewToken).not.toBe(first.previewToken)

      yield* sendFeedback(deps, ada, 'ws-1', first)
      yield* sendFeedback(deps, ada, 'ws-1', again)

      expect(new Set(filed.map(feedback => feedback.submissionId)).size).toBe(2)
    })
  )

  it.effect("refuses a token not previewed, changed, or another person's, writing nothing", () =>
    Effect.gen(function* () {
      const { deps, filed } = setup()
      const { previewToken } = yield* previewFeedback(deps, ada, 'ws-1', { kind: 'bug', text: 'Sync hangs' })
      const changed = `${withText(previewToken, 'Sync hangs badly')}.${previewToken.split('.')[1]}`
      const refused = 'This Feedback was not previewed, or changed after its preview; preview it again'

      expect(yield* messageOf(sendFeedback(deps, ada, 'ws-1', { previewToken: 'made-up' }))).toBe(refused)
      expect(yield* messageOf(sendFeedback(deps, ada, 'ws-1', { previewToken: changed }))).toBe(refused)
      expect(yield* messageOf(sendFeedback(deps, bob, 'ws-1', { previewToken }))).toBe(refused)
      expect(yield* messageOf(sendFeedback(deps, ada, 'ws-2', { previewToken }))).toBe(refused)
      expect(filed).toEqual([])
    })
  )

  it.effect('refuses a credential again at filing, even in a validly signed payload', () =>
    Effect.gen(function* () {
      const { deps, filed } = setup()
      // A token signed before the check, as one from an older control plane would be.
      const { previewToken } = yield* previewFeedback(deps, ada, 'ws-1', { kind: 'bug', text: 'clean' })
      const encoded = withText(previewToken, 'ok\npassword=Hunter2Hunter2')
      const signed = `${encoded}.${hmacSha256('test-secret', `kitman-feedback-preview.v1:${encoded}`, 'base64url')}`

      expect(yield* messageOf(sendFeedback(deps, ada, 'ws-1', { previewToken: signed }))).toBe(
        'Line 2 holds what looks like a credential; remove it before sending'
      )
      expect(filed).toEqual([])
    })
  )

  it.effect('refuses an agent sending, and every send with neither Kitman Workspace nor forwarding', () =>
    Effect.gen(function* () {
      const { deps, filed } = setup()
      const preview = yield* previewFeedback(deps, ada, 'ws-1', { kind: 'idea', text: 'Dark mode' })
      const unconfigured = { ...deps, configured: false }

      expect(yield* messageOf(sendFeedback(deps, agent, 'ws-1', preview))).toBe(
        'Agents do not send ideas; draft one for a person'
      )

      const bug = yield* previewFeedback(deps, ada, 'ws-1', { kind: 'bug', text: 'Sync hangs' })

      expect(yield* messageOf(sendFeedback(deps, agent, 'ws-1', bug))).toContain('evidence only')

      const messages = [
        yield* messageOf(sendFeedback(unconfigured, ada, 'ws-1', preview)),
        yield* messageOf(sendFeedbackBug(unconfigured, agent, 'ws-1', { runIds: [runId] })),
        yield* messageOf(previewFeedback(unconfigured, ada, 'ws-1', { kind: 'idea', text: 'x' }))
      ]

      expect(new Set(messages)).toEqual(
        new Set([
          'This control plane does not forward Kitman Feedback (KITMAN_FEEDBACK_INTAKE_URL is none), so nothing was sent'
        ])
      )
      expect(filed).toEqual([])
    })
  )
})

describe("An agent's Kitman Feedback bug", () => {
  it.effect('sends evidence only when the Workspace allows, and is refused while it does not', () =>
    Effect.gen(function* () {
      const allowed = setup()

      expect(yield* sendFeedbackBug(allowed.deps, agent, 'ws-1', { runIds: [runId] })).toMatchObject({ kind: 'bug' })
      expect(allowed.filed).toMatchObject([
        {
          payload: { kind: 'bug', evidence, kitmanVersion: '0.12.3', hosting: 'cloud' },
          sender: { type: 'agent', id: 'agent-1', runId }
        }
      ])
      expect(allowed.filed[0]?.payload).not.toHaveProperty('text')

      const off = setup({ agentMaySendBug: () => Effect.succeed(false) })

      expect(yield* messageOf(sendFeedbackBug(off.deps, agent, 'ws-1', { runIds: [runId] }))).toBe(
        'This Workspace does not let agents send Kitman Feedback'
      )
      expect(off.filed).toEqual([])
    })
  )

  it.effect('refuses a person, who sends only what they previewed', () =>
    Effect.gen(function* () {
      const { deps, filed, evidenceAsked } = setup()

      expect(yield* messageOf(sendFeedbackBug(deps, ada, 'ws-1', { runIds: [runId] }))).toBe(
        'People send Kitman Feedback they have previewed, with feedback.preview and feedback.send'
      )
      expect(filed).toEqual([])
      expect(evidenceAsked).toEqual([])
    })
  )
})

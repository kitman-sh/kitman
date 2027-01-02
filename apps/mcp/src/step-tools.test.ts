import { mintStepCredential, Question, QuestionBlock, splitBlock, StepDecisionAsk, stepDecision } from '@kitman/core'
import { decodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { type CallToolResult, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { describe, expect, it } from '@effect/vitest'
import { testLoop } from '@kitman-sh/sdk/loop'
import { makeCompression } from '@kitman/core/compression'
import { sha256Hasher } from '@kitman/core/crypto'
import pm from '../../../kits/software-engineering/src/pm'
import { McpPlatformLive } from './platform'
import { createStepMcpServer } from './server'
import { blockExamples, registerStepTools, type StepToolsInput } from './step-tools'
import { jsonText } from './test-support'

const credential = mintStepCredential('secret', { stepAttemptId: 'attempt-1', leaseId: 'lease-1', fencingToken: '1' })

type ToolOptions = {
  readonly inputSchema?: unknown
  readonly outputSchema?: unknown
  readonly description?: string
  readonly annotations?: { readonly readOnlyHint?: boolean }
}

function tools(
  respond: (request: Request) => Response | Promise<Response>,
  fileRoots?: readonly string[],
  skillsDir?: string,
  fittingSkills?: readonly string[],
  logDir?: string,
  sandbox?: StepToolsInput['sandbox'],
  loginFile?: string,
  extra?: Partial<Pick<StepToolsInput, 'questionId' | 'replyMessageId'>>
) {
  const requests: Request[] = []
  const handlers = new Map<string, (args: JsonObject) => Promise<CallToolResult>>()
  const options = new Map<string, ToolOptions>()

  const registerTool = (
    name: string,
    toolOptions: ToolOptions,
    handler: (args: JsonObject) => Promise<CallToolResult>
  ) => {
    options.set(name, toolOptions)
    handlers.set(name, handler)
  }

  registerStepTools({ registerTool }, schema => schema, {
    apiUrl: 'https://kitman.test',
    stepCredential: credential,
    answerPollInterval: '1 millis',
    ...(fileRoots === undefined ? undefined : { fileRoots }),
    ...(skillsDir === undefined ? undefined : { skillsDir }),
    ...(fittingSkills === undefined ? undefined : { fittingSkills }),
    ...(logDir === undefined ? undefined : { logDir }),
    ...(sandbox === undefined ? undefined : { sandbox }),
    ...(loginFile === undefined ? undefined : { loginFile }),
    ...extra,
    fetch: (input, init) => {
      const request = new Request(input, init)
      requests.push(request)

      return Promise.resolve(respond(request))
    }
  })

  const call = (name: string, args: JsonObject = {}) => {
    const handler = handlers.get(name)

    if (handler === undefined) throw new Error(`missing tool ${name}`)

    return Effect.promise(() => handler(args))
  }

  return { call, requests, options }
}

const question = (status: string, answer?: string) => ({
  id: 'question-1',
  status,
  prompt: 'Which identity provider?',
  options: ['Okta', 'Entra'],
  ...(answer === undefined ? undefined : { answer: { value: answer } })
})

/** Kitman as `ask` and `attach_file` see it: it keeps the Question asked, and answers it on the first read. */
const decisionKitman = (answer: string) => {
  let files = 0
  let asked: StepDecisionAsk | undefined

  const read = (status: 'open' | 'answered') =>
    Effect.gen(function* () {
      if (asked === undefined) return yield* Effect.die('nothing was asked')

      const { answerSchema, ...declared } = stepDecision(asked, asked.split !== undefined)

      const decision =
        asked.split === undefined
          ? declared
          : { ...declared, blocks: [...(declared.blocks ?? []), splitBlock(asked.split)] }

      return yield* Schema.decodeEffect(Question)({
        id: 'question-1',
        workspaceId: 'workspace-1',
        runId: 'run-1',
        stepKey: 'implement',
        waitId: 'wait-1',
        prompt: asked.question,
        ...(answerSchema === undefined ? undefined : { answerSchema }),
        decision,
        acceptsDrafts: true,
        askerWriting: false,
        responderPolicy: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
        status,
        ...(status === 'open'
          ? undefined
          : { answer: { value: answer, answeredAt: '2026-12-21T00:00:00.000Z', idempotencyKey: 'key-1' } }),
        createdAt: '2026-12-21T00:00:00.000Z',
        updatedAt: '2026-12-21T00:00:00.000Z'
      }).pipe(Effect.orDie)
    })

  const answered = (request: Request) =>
    Effect.gen(function* () {
      if (request.method === 'PUT') return new Response(null, { status: 200 })

      if (request.url.endsWith('/files')) {
        files += 1

        return Response.json({ ...slot, file: { ...slot.file, id: `file-${files}` } })
      }

      if (request.url.endsWith('/complete'))
        return Response.json({ ...slot.file, id: `file-${files}`, status: 'available' })

      if (request.method === 'GET') return Response.json(yield* read('answered'))

      const body = yield* Effect.promise(() => request.json())
      asked = yield* Schema.decodeUnknownEffect(StepDecisionAsk)(body).pipe(Effect.orDie)

      return Response.json(yield* read('open'))
    })

  const respond = (request: Request) => Effect.runPromise(answered(request))

  return { respond, opened: read('open') }
}

describe('request_network_host', () => {
  const inSandbox = (sandbox: StepToolsInput['sandbox'], respond: (request: Request) => Response) =>
    tools(respond, undefined, undefined, undefined, undefined, sandbox)

  it.each(['srt', 'docker', 'host', undefined] as const)('is no tool of a Step in %s', sandbox => {
    const { options } = inSandbox(sandbox, () => Response.json({}))

    expect([...options.keys()]).not.toContain('request_network_host')
    expect([...options.keys()]).toContain('ask')
  })

  it.effect.each([
    [{ result: 'requested' }, 'go on with other work'],
    [{ result: 'already_allowed' }, 'already reach docs.example.com'],
    [{ result: 'blocked', level: 'team' }, 'The Team blocks docs.example.com'],
    [{ result: 'refused' }, 'refused docs.example.com'],
    [{ result: 'not_available' }, 'cannot ask for a host']
  ] as const)('asks Kitman once in vm and returns %j without waiting', ([answer, said]) =>
    Effect.gen(function* () {
      const { call, requests } = inSandbox('vm', () => Response.json(answer))

      const result = yield* call('request_network_host', {
        host: 'docs.example.com',
        reason: 'It holds the API reference.'
      })

      expect(result.structuredContent).toEqual({ ...answer, next: expect.stringContaining(said) })
      expect(result.isError).toBeUndefined()
      expect(result.content).toEqual([{ type: 'text', text: jsonText(result.structuredContent) }])
      expect(requests.map(request => [request.method, request.url])).toEqual([
        ['POST', 'https://kitman.test/v1/step-attempts/attempt-1/network-hosts']
      ])
      expect(yield* Effect.promise(() => requests[0]?.json() ?? Promise.resolve())).toEqual({
        host: 'docs.example.com',
        reason: 'It holds the API reference.'
      })
    })
  )

  it.effect('says why Kitman takes no such host', () =>
    Effect.gen(function* () {
      const { call } = inSandbox('vm', () =>
        Response.json({ error: { code: 'bad_request', message: 'No such host.' } }, { status: 400 })
      )

      const result = yield* call('request_network_host', { host: 'https://docs.example.com/x', reason: 'Docs.' })

      expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('No such host.') }] })
    })
  )
})

describe('StepAttempt MCP tools', () => {
  it.effect('ask puts a Question on the Run and waits on Kitman for its answer', () =>
    Effect.gen(function* () {
      let reads = 0

      const { call, requests } = tools(request =>
        request.method === 'POST'
          ? Response.json(question('open'))
          : Response.json((reads += 1) < 3 ? question('open') : question('answered', 'Okta'))
      )

      const result = yield* call('ask', {
        prompt: 'Which identity provider?',
        options: [{ value: 'Okta', description: 'What the team signs in with today.' }, 'Entra'],
        recommended: 'Okta',
        recommendationReason: 'The team already uses it.'
      })

      expect(result.content).toEqual([{ type: 'text', text: '{"answer":"Okta","questionId":"question-1"}' }])
      expect(result.structuredContent).toEqual({ answer: 'Okta', questionId: 'question-1' })
      expect(requests[0]?.url).toBe('https://kitman.test/v1/step-attempts/attempt-1/questions')
      expect(yield* Effect.promise(() => requests[0]?.text() ?? Promise.resolve(''))).toBe(
        '{"prompt":"Which identity provider?","options":[{"value":"Okta","description":"What the team signs in with today."},"Entra"],"recommended":"Okta","recommendationReason":"The team already uses it."}'
      )
      expect(requests.at(-1)?.url).toBe(
        'https://kitman.test/v1/step-attempts/attempt-1/questions/question-1?waitSeconds=8'
      )
      expect(reads).toBe(3)
    })
  )

  it.effect('ask returns a drafted option whole when it was chosen, since its id alone says nothing', () =>
    Effect.gen(function* () {
      const drafted = { optionId: 'draft-1', label: 'Behind a flag', consequence: 'Nobody sees it yet.' }
      const settled = question('answered', 'draft-1')

      const { call } = tools(() => Response.json({ ...settled, answer: { ...settled.answer, drafted } }))

      const result = yield* call('ask', {
        prompt: 'Which path?',
        recommended: 'Narrow',
        recommendationReason: 'It is faster.'
      })

      expect(result.structuredContent).toEqual({ answer: { drafted }, questionId: 'question-1' })
    })
  )

  it.effect('ask sends humanOnly when the agent declares it', () =>
    Effect.gen(function* () {
      const { call, requests } = tools(() => Response.json(question('answered', 'Okta')))

      yield* call('ask', {
        prompt: 'Which identity provider?',
        options: ['Okta', 'Entra'],
        recommended: 'Okta',
        recommendationReason: 'The team already uses it.',
        humanOnly: true
      })

      expect(yield* Effect.promise(() => requests[0]?.text() ?? Promise.resolve(''))).toContain('"humanOnly":true')
    })
  )

  it.effect(
    'ask in the old shape takes an answer in words beside its options, returns the words, and is not what the tool advertises',
    () =>
      Effect.gen(function* () {
        const words = 'Neither: fix the failing deploys first.'
        const { call, requests, options } = tools(() => Response.json(question('answered', words)))

        const result = yield* call('ask', {
          prompt: 'Which identity provider?',
          options: ['Okta', 'Entra'],
          recommended: 'Okta',
          recommendationReason: 'The team already uses it.',
          freeText: true
        })

        expect(result.structuredContent).toEqual({ answer: words, questionId: 'question-1' })
        expect(yield* Effect.promise(() => requests[0]?.json() ?? Promise.resolve())).toMatchObject({
          options: ['Okta', 'Entra'],
          freeText: true
        })
        expect(options.get('ask')).toHaveProperty('inputSchema.properties.question')
        expect(options.get('ask')).not.toHaveProperty('inputSchema.properties.freeText')
      })
  )

  it.effect('ask puts no split that also takes an answer in words', () =>
    Effect.gen(function* () {
      const { call, requests } = tools(() => Response.json(question('open')))

      const result = yield* call('ask', {
        ...splitAsk([{ title: 'Show it', promise: 'A person sees it.', criteria: ['It shows.'] }]),
        freeText: true
      })

      expect(result.isError).toBe(true)
      expect(result.content).toEqual([
        {
          type: 'text',
          text: 'Question not asked. A Question with `split` takes no answer in words: leave out `freeText`.'
        }
      ])
      expect(requests).toEqual([])
    })
  )

  const splitAsk = (split: JsonObject[], options: readonly string[] = ['Split', 'Build it whole']) => ({
    prompt: 'Split this Task?',
    options: [...options],
    recommended: options[0] ?? '',
    recommendationReason: 'Two promises.',
    split
  })

  it.effect('ask sends a split with each entry as the agent gave it', () =>
    Effect.gen(function* () {
      const { call, requests } = tools(() => Response.json(question('answered', 'Build it whole')))

      const entries = [
        { title: ' Show it ', promise: 'A person sees it.', criteria: ['The form shows it.'] },
        { title: 'Check it', promise: 'Kitman checks it.', criteria: ['Kitman checks it.', 'It is refused.'] }
      ]

      const result = yield* call('ask', splitAsk(entries))

      expect(result.structuredContent).toEqual({ answer: 'Build it whole', questionId: 'question-1' })
      expect(yield* Effect.promise(() => requests[0]?.text() ?? Promise.resolve(''))).toContain(
        `"split":${jsonText(entries)}`
      )
    })
  )

  it.effect('ask refuses an entry with a malformed field, saying which, and asks nothing', () =>
    Effect.gen(function* () {
      const { call, requests } = tools(() => Response.json(question('open')))

      const result = yield* call(
        'ask',
        splitAsk([
          { title: 'Show it', promise: 'A person sees it.', criteria: ['The form shows it.'] },
          { title: 'Odd', promise: 7, criteria: ['A criterion.'] }
        ])
      )

      expect(result.isError).toBe(true)
      expect(result.content).toEqual([
        expect.objectContaining({ text: expect.stringContaining('Entry 2 of `split` has no Promise') })
      ])
      expect(requests).toEqual([])
    })
  )

  it.effect('ask refuses a Promise of two sentences, and asks nothing', () =>
    Effect.gen(function* () {
      const { call, requests } = tools(() => Response.json(question('open')))

      const result = yield* call(
        'ask',
        splitAsk([
          {
            title: 'Show it',
            promise: 'The form shows the proposal. The CLI prints the proposal.',
            criteria: ['The form shows it.']
          }
        ])
      )

      expect(result.isError).toBe(true)
      expect(result.content).toEqual([
        expect.objectContaining({ text: expect.stringContaining('its Promise is more than one sentence') })
      ])
      expect(requests).toEqual([])
    })
  )

  it.effect("ask shows the agent Kitman's refusal of a split against the Task", () =>
    Effect.gen(function* () {
      const refusal = "Question not asked. Entry 1 of `split`, criterion 1: not one of the Task's acceptance criteria."

      const { call } = tools(() => Response.json({ code: 'question_split_invalid', message: refusal }, { status: 400 }))

      const result = yield* call(
        'ask',
        splitAsk([{ title: 'Show it', promise: 'A person sees it.', criteria: ['c'.repeat(4_000)] }])
      )

      expect(result.isError).toBe(true)
      expect(result.content).toEqual([expect.objectContaining({ text: expect.stringContaining(refusal) })])
    })
  )

  it.effect('ask refuses a split whose options are not Split and Build it whole, and asks nothing', () =>
    Effect.gen(function* () {
      const { call, requests } = tools(() => Response.json(question('open')))

      const result = yield* call(
        'ask',
        splitAsk([{ title: 'Show it', promise: 'A person sees it.', criteria: ['The form shows it.'] }], ['Yes', 'No'])
      )

      expect(result.isError).toBe(true)
      expect(result.content).toEqual([
        expect.objectContaining({ text: expect.stringContaining('exactly the options') })
      ])
      expect(requests).toEqual([])
    })
  )

  it.effect('ask opens a Question with options, a before-after block of two attached Run Files and a table', () =>
    Effect.gen(function* () {
      const { workspace, tmp } = yield* directories
      const kitman = decisionKitman('new')
      const { call } = tools(kitman.respond, [workspace, tmp])
      const before = yield* call('attach_file', { path: 'after.png' })
      const after = yield* call('attach_file', { path: 'after.png' })

      expect([before.structuredContent, after.structuredContent]).toEqual([
        { runFile: 'file-1', kind: 'image' },
        { runFile: 'file-2', kind: 'image' }
      ])

      const options = [
        { id: 'new', label: 'New layout', consequence: 'Every page changes.' },
        { id: 'old', label: 'Old layout', consequence: 'Nothing changes.', action: 'Keep' }
      ]

      const body = [
        {
          kind: 'before-after',
          pairs: [{ target: 'Inbox', variant: 'phone', before: 'file-1', after: 'file-2' }]
        },
        { kind: 'table', columns: ['Layout', 'Taps'], rows: [['New', '2']] }
      ]

      const recommendation = { option: 'new', why: 'It takes fewer taps.' }
      const result = yield* call('ask', { question: 'Which layout ships?', options, recommendation, body })

      expect(result.structuredContent).toEqual({ answer: 'new', questionId: 'question-1' })

      const opened = yield* kitman.opened

      expect(opened.prompt).toBe('Which layout ships?')
      expect(opened.options).toBeUndefined()
      expect(opened.decision).toMatchObject({ options, recommendation, blocks: body })
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('ask refuses free text with no answer schema, naming the rule, and asks nothing', () =>
    Effect.gen(function* () {
      const { call, requests } = tools(() => Response.json(question('open')))

      const result = yield* call('ask', {
        question: 'Which Secret holds the token?',
        recommendation: { informationOnly: true, why: 'Only you know its name.' }
      })

      expect(result.isError).toBe(true)
      expect(result.content).toEqual([
        expect.objectContaining({ text: expect.stringContaining('Question not asked (decision_no_answer)') })
      ])
      expect(requests).toEqual([])
    })
  )

  it.effect('ask opens an informationOnly Question with a string schema, and returns the string', () =>
    Effect.gen(function* () {
      const kitman = decisionKitman('"GRAFANA_TOKEN"')
      const { call } = tools(kitman.respond)

      const result = yield* call('ask', {
        question: 'Which Secret holds the token?',
        answerSchema: { type: 'string' },
        recommendation: { informationOnly: true, why: 'Only you know its name.' }
      })

      expect(result.structuredContent).toEqual({ answer: 'GRAFANA_TOKEN', questionId: 'question-1' })
      expect((yield* kitman.opened).answerSchema).toEqual({ type: 'string' })
    })
  )

  const splitDecision = {
    question: 'Split this Task?',
    options: [
      { id: 'split', label: 'Split', consequence: 'The CLI becomes a new Task.' },
      { id: 'whole', label: 'Build it whole', consequence: 'This Task keeps every criterion.' }
    ],
    recommendation: { option: 'split', why: 'Two promises.' },
    split: [{ title: 'Print it', promise: 'The CLI prints it.', criteria: ['The CLI prints it.'] }]
  }

  it.effect(
    'ask opens a split with its two option ids and a table of the proposed Tasks, and returns its approval',
    () =>
      Effect.gen(function* () {
        const kitman = decisionKitman('split')
        const { call } = tools(kitman.respond)
        const result = yield* call('ask', splitDecision)

        expect(result.structuredContent).toEqual({ answer: 'split', questionId: 'question-1' })
        expect((yield* kitman.opened).decision?.options?.map(option => option.id)).toEqual(['split', 'whole'])
        expect((yield* kitman.opened).decision?.blocks).toEqual([
          {
            kind: 'table',
            columns: ['New Task', 'Promise', 'Criterion that moves'],
            rows: [['Print it', 'The CLI prints it.', 'The CLI prints it.']]
          }
        ])
      })
  )

  it.effect('ask refuses a split whose options are swapped or malformed, and asks nothing', () =>
    Effect.gen(function* () {
      const { call, requests } = tools(() => Response.json(question('open')))

      const swapped = yield* call('ask', {
        ...splitDecision,
        options: [
          { id: 'split', label: 'Build it whole', consequence: 'Swapped.' },
          { id: 'whole', label: 'Split', consequence: 'Swapped.' }
        ]
      })

      const unnamed = yield* call('ask', { ...splitDecision, split: [{ title: 'Print it', criteria: ['A.'] }] })

      expect(swapped.content).toEqual([
        expect.objectContaining({ text: expect.stringContaining('exactly the options') })
      ])
      expect(unnamed.content).toEqual([
        expect.objectContaining({ text: expect.stringContaining('Entry 1 of `split` has no Promise') })
      ])
      expect(requests).toEqual([])
    })
  )

  it.effect("ask's own argument schema takes a decision with every block kind", () =>
    Effect.gen(function* () {
      const kitman = decisionKitman('new')

      const server = createStepMcpServer({
        apiUrl: 'https://kitman.test',
        stepCredential: credential,
        fetch: (input, init) => kitman.respond(new Request(input, init))
      })

      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
      yield* Effect.promise(() => server.connect(transport))

      const response = yield* Effect.promise(() =>
        transport.handleRequest(
          new Request('http://localhost/mcp', {
            method: 'POST',
            headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
            body: jsonText({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: {
                name: 'ask',
                arguments: {
                  question: 'Which layout ships?',
                  options: [
                    {
                      id: 'new',
                      label: 'New layout',
                      consequence: 'Every page changes.',
                      preview: blockExamples[0] ?? {}
                    }
                  ],
                  recommendation: { option: 'new', why: 'It takes fewer taps.' },
                  body: [...blockExamples],
                  unanswered: { applies: 'new', on: '2026-12-31T00:00:00.000Z' },
                  kind: 'taste',
                  holds: ['task-1']
                }
              }
            })
          })
        )
      )

      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        result: { structuredContent: { answer: 'new', questionId: 'question-1' } }
      })
      expect((yield* kitman.opened).decision?.blocks).toEqual(blockExamples)
      yield* Effect.promise(() => server.close())
    })
  )

  it('ask teaches one valid example of every block kind, and what it refuses', () => {
    const { options } = tools(() => Response.json({}))
    const description = options.get('ask')?.description ?? ''

    expect(blockExamples.map(example => example.kind)).toEqual(
      QuestionBlock.members.map(member => member.fields.kind.literal)
    )

    for (const example of blockExamples) {
      expect(Schema.is(QuestionBlock)(example)).toBe(true)
      expect(description).toContain(jsonText(example))
    }

    expect(description).toContain('neither options nor an answerSchema is refused')
  })

  it.effect('ask reports a Question cancelled with its Run as a tool error', () =>
    Effect.gen(function* () {
      const { call } = tools(request =>
        Response.json(request.method === 'POST' ? question('open') : question('cancelled'))
      )

      const result = yield* call('ask', {
        prompt: 'Which identity provider?',
        recommended: 'Okta',
        recommendationReason: 'The team already uses it.'
      })

      expect(result.isError).toBe(true)
    })
  )

  it.effect('ask refuses a Question without a recommendation and asks nothing, saying what to add', () =>
    Effect.gen(function* () {
      const requests: Request[] = []

      const server = createStepMcpServer({
        apiUrl: 'https://kitman.test',
        stepCredential: credential,
        fetch: input => {
          requests.push(new Request(input))

          return Promise.resolve(Response.json(question('open')))
        }
      })

      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
      yield* Effect.promise(() => server.connect(transport))

      const response = yield* Effect.promise(() =>
        transport.handleRequest(
          new Request('http://localhost/mcp', {
            method: 'POST',
            headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
            body: jsonText({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'ask', arguments: { prompt: 'Which identity provider?', options: ['Okta', 'Entra'] } }
            })
          })
        )
      )

      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        result: {
          isError: true,
          content: [
            {
              type: 'text',
              text: expect.stringContaining(
                'Question not asked. Add `recommended`: the answer you would pick, one of: Okta, Entra.'
              )
            }
          ]
        }
      })
      expect(requests).toEqual([])
      yield* Effect.promise(() => server.close())
    })
  )

  it.effect('ask lets a free-text Question that only asks for information recommend nothing, saying why', () =>
    Effect.gen(function* () {
      const { call, requests } = tools(request =>
        Response.json(request.method === 'POST' ? question('open') : question('answered', 'GRAFANA_TOKEN'))
      )

      const result = yield* call('ask', {
        prompt: 'Which Secret holds the Grafana token?',
        informationOnly: true,
        recommendationReason: 'Only you know the name of the Secret.'
      })

      expect(result.structuredContent).toEqual({ answer: 'GRAFANA_TOKEN', questionId: 'question-1' })
      expect(requests).not.toEqual([])
    })
  )

  it.effect('step_brief reads the brief for the credential’s StepAttempt', () =>
    Effect.gen(function* () {
      const { call, requests } = tools(() =>
        Response.json({ stepAttemptId: 'attempt-1', harness: 'pi', prompt: 'Do the Task.', outputSchema: {} })
      )

      const result = yield* call('step_brief')

      expect(result.content).toEqual([{ type: 'text', text: 'Do the Task.' }])
      expect(result.structuredContent).toBeUndefined()
      expect(requests[0]?.url).toBe('https://kitman.test/v1/step-attempts/attempt-1/brief')
      expect(requests[0]?.headers.get('x-kitman-step-credential')).toBe(credential)
    })
  )

  it.effect('step_brief returns a long brief in pages that join into the prompt exactly', () =>
    Effect.gen(function* () {
      const prompt = Array.from({ length: 100_000 }, (_, index) => String.fromCharCode(97 + (index % 26))).join('')

      const { call, options } = tools(() =>
        Response.json({ stepAttemptId: 'attempt-1', harness: 'pi', prompt, outputSchema: {} })
      )

      const pages: string[] = []
      let offset: number | undefined = 0

      while (offset !== undefined) {
        const result: CallToolResult = yield* call('step_brief', offset === 0 ? {} : { offset })
        const first = result.content[0]
        const page = first?.type === 'text' ? first.text : ''

        expect(result.structuredContent).toBeUndefined()
        expect(page.length).toBeLessThanOrEqual(30_000)
        const next = /\n\[brief continues: call step_brief with offset (\d+); (\d+) characters left\]$/u.exec(page)
        pages.push(next === null ? page : page.slice(0, next.index))
        offset = next === null ? undefined : Number(next[1])

        if (next !== null) expect(Number(next[2])).toBe(prompt.length - Number(next[1]))
      }

      expect(pages.length).toBeGreaterThan(1)
      expect(pages.join('')).toBe(prompt)
      expect(options.get('step_brief')?.outputSchema).toBeUndefined()
    })
  )

  it.effect('submit_output returns a refusal as a tool error the agent can repair', () =>
    Effect.gen(function* () {
      const { call, requests } = tools(() =>
        Response.json({ status: 'rejected', message: '/: must have required properties summary', submissionsLeft: 1 })
      )

      const result = yield* call('submit_output', { output: { outcome: 'handed_off' } })

      expect(result.isError).toBe(true)
      expect(result.content).toEqual([
        {
          type: 'text',
          text: 'Output refused: /: must have required properties summary. Correct it and submit once more.'
        }
      ])
      expect(yield* Effect.promise(() => requests[0]?.text() ?? Promise.resolve(''))).toBe(
        '{"output":{"outcome":"handed_off"}}'
      )
    })
  )

  it.effect('submit_output waits on the Question a second refusal parks the Step on, and passes on its answer', () =>
    Effect.gen(function* () {
      let reads = 0
      const refusal = 'Output refused: output.summary looks like a credential at characters 36–43'

      const { call, requests } = tools(request =>
        request.method === 'POST'
          ? Response.json({ status: 'parked', message: refusal, question: question('open') })
          : Response.json((reads += 1) < 2 ? question('open') : question('answered', 'Write <password> instead.'))
      )

      const result = yield* call('submit_output', { output: { summary: 'x' } })

      expect(result.isError).toBe(true)
      expect(result.content).toEqual([
        {
          type: 'text',
          text: `Output refused again: ${refusal}. Your Step waited for a person, who answered: “Write <password> instead.” Correct the Output as they say and submit it again; you have one more submission and one repair.`
        }
      ])
      expect(requests.at(-1)?.url).toBe(
        'https://kitman.test/v1/step-attempts/attempt-1/questions/question-1?waitSeconds=8'
      )
    })
  )

  it.effect('submit_output stops the agent when the parked Question closes without an answer', () =>
    Effect.gen(function* () {
      const { call } = tools(request =>
        request.method === 'POST'
          ? Response.json({ status: 'parked', message: 'Output refused: bad', question: question('open') })
          : Response.json(question('cancelled'))
      )

      const result = yield* call('submit_output', { output: { summary: 'x' } })

      expect(result.isError).toBe(true)
      expect(result.content).toEqual([
        {
          type: 'text',
          text: 'Output refused again: Output refused: bad. The Question it put to a person was closed without an answer (cancelled). Stop working.'
        }
      ])
    })
  )

  it.effect('submit_output confirms an accepted Output', () =>
    Effect.gen(function* () {
      const { call } = tools(() => Response.json({ status: 'accepted' }))

      expect((yield* call('submit_output', { output: {} })).isError).toBeUndefined()
    })
  )

  it.effect('submit_output submits a bare Output, without the output wrapper, as the Output', () =>
    Effect.gen(function* () {
      const { call, requests } = tools(() => Response.json({ status: 'accepted' }))

      expect((yield* call('submit_output', { title: 'Fix login', claims: [] })).isError).toBeUndefined()
      expect(yield* Effect.promise(() => requests[0]?.json() ?? Promise.resolve())).toEqual({
        output: { title: 'Fix login', claims: [] }
      })
    })
  )

  it.effect('submit_output takes the whole arguments as the Output when output sits beside other fields', () =>
    Effect.gen(function* () {
      const { call, requests } = tools(() => Response.json({ status: 'accepted' }))

      yield* call('submit_output', { output: { a: 1 }, summary: 'Done.' })

      expect(yield* Effect.promise(() => requests[0]?.json() ?? Promise.resolve())).toEqual({
        output: { output: { a: 1 }, summary: 'Done.' }
      })
    })
  )

  it.effect.each([
    [
      { title: 'Fix login', claims: ['Tests pass.'] },
      { title: 'Fix login', claims: ['Tests pass.'] }
    ],
    [
      { output: 'Done', summary: 'Complete' },
      { output: 'Done', summary: 'Complete' }
    ],
    [{ output: ['a'] }, { output: ['a'] }],
    [{ output: null }, { output: null }],
    [{ output: { summary: 'Done' } }, { summary: 'Done' }]
  ])('the Step MCP server submits %j as %j', ([args, submitted]) =>
    Effect.gen(function* () {
      const bodies: string[] = []

      const server = createStepMcpServer({
        apiUrl: 'https://kitman.test',
        stepCredential: credential,
        fetch: (input, init) => {
          const request = new Request(input, init)

          return request.text().then(body => {
            bodies.push(body)

            return Response.json({ status: 'accepted' })
          })
        }
      })

      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
      yield* Effect.promise(() => server.connect(transport))

      const response = yield* Effect.promise(() =>
        transport.handleRequest(
          new Request('http://localhost/mcp', {
            method: 'POST',
            headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
            body: jsonText({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'submit_output', arguments: args }
            })
          })
        )
      )

      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        result: { content: [{ type: 'text', text: 'Output accepted. Your Step is done.' }] }
      })
      expect(bodies.map(body => JSON.parse(body))).toEqual([{ output: submitted }])
      yield* Effect.promise(() => server.close())
    })
  )

  it('session_update says to skip it right before submit_output', () => {
    const description = tools(() => Response.json({})).options.get('session_update')?.description

    expect(description).toContain('Never call it just before submit_output')
    expect(description).toContain('a retry without your conversation would have to redo')
  })

  it.effect('session_update records a SessionUpdate against the credential’s StepAttempt', () =>
    Effect.gen(function* () {
      const { call, requests } = tools(() => Response.json({ recorded: true }))

      expect((yield* call('session_update', { kind: 'progress', content: 'Parser done.' })).isError).toBeUndefined()
      expect(requests[0]?.url).toBe('https://kitman.test/v1/step-attempts/attempt-1/session-updates')
      expect(yield* Effect.promise(() => requests[0]?.json() ?? Promise.resolve())).toEqual({
        kind: 'progress',
        content: 'Parser done.'
      })
    })
  )
})

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01])

/** A workspace and a temp directory the agent may attach from, beside a directory it may not. */
const directories = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-attach-' })
  const [workspace, tmp, outside] = [`${root}/workspace`, `${root}/tmp`, `${root}/outside`]

  for (const directory of [workspace, tmp, outside]) yield* fs.makeDirectory(directory)
  yield* fs.writeFile(`${workspace}/after.png`, png)
  yield* fs.writeFile(`${tmp}/trace.png`, png)
  yield* fs.writeFile(`${outside}/secret.png`, png)
  yield* fs.symlink(`${outside}/secret.png`, `${workspace}/link.png`)

  return { workspace, tmp, outside }
})

const slot = {
  file: {
    id: 'file-1',
    runId: 'run-1',
    step: 'build',
    name: 'after.png',
    contentType: 'image/png',
    kind: 'image',
    byteSize: png.byteLength,
    sha256: '275f1bcbbb585c71e3b2184304eccfa0e37de92022ca3b6f4e9c10df32318d85',
    status: 'uploading'
  },
  upload: { kind: 'single', url: 'https://storage.kitman.test/upload', expiresAt: '2026-10-25T12:15:00.000Z' }
}

const failedCheck = {
  evidenceId: 'evidence-1',
  step: 'verify:1',
  name: 'test',
  command: 'bun run test',
  preExisting: false,
  tree: 'c14fff45',
  revision: 'abc123',
  failedTests: ['sum.test.ts > adds']
}

const logUrl = 'https://storage.kitman.test/log?signature=presigned'

const checkTools = (
  tmp: string,
  log: Response | undefined,
  checks = [failedCheck],
  logDir?: string,
  output: { readonly outputTail?: string; readonly logMissing?: string } = {}
) =>
  tools(
    request => {
      if (request.url === logUrl) return log ?? new Response(null, { status: 500 })

      if (request.url.endsWith('/checks')) return Response.json({ checks })

      return Response.json({
        check: failedCheck,
        outputTail: 'error: script "test:suites" exited with code 1',
        ...output,
        ...(log === undefined
          ? undefined
          : { log: { url: logUrl, byteSize: 1, expiresAt: '2026-11-25T12:00:00.000Z' } })
      })
    },
    [tmp, tmp],
    undefined,
    undefined,
    logDir
  )

const textOf = (result: CallToolResult) => {
  const [content] = result.content

  return content?.type === 'text' ? content.text : ''
}

const tempRoot = Effect.flatMap(FileSystem.FileSystem, fs => fs.makeTempDirectoryScoped({ prefix: 'kitman-check-' }))

describe('check_output', () => {
  it.effect('lists the failed checks with their failing tests', () =>
    Effect.gen(function* () {
      const { call, requests } = checkTools(yield* tempRoot, undefined)

      expect(textOf(yield* call('check_output'))).toBe(
        '- test (`bun run test`, verify:1, tree c14fff45, evidence evidence-1)\n  Failing tests:\n  - sum.test.ts > adds'
      )
      expect(requests.map(request => request.url)).toEqual(['https://kitman.test/v1/step-attempts/attempt-1/checks'])
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('names the failing tests of each check’s newest failure, and counts its older ones’', () =>
    Effect.gen(function* () {
      const older = { ...failedCheck, evidenceId: 'evidence-0', step: 'verify:0', tree: 'aa11' }

      const lint = {
        ...older,
        evidenceId: 'evidence-2',
        name: 'lint',
        command: 'bun run lint',
        failedTests: ['a', 'b']
      }

      const { call } = checkTools(yield* tempRoot, undefined, [failedCheck, older, lint])

      expect(textOf(yield* call('check_output'))).toBe(
        [
          '- test (`bun run test`, verify:1, tree c14fff45, evidence evidence-1)',
          '  Failing tests:',
          '  - sum.test.ts > adds',
          '- test (`bun run test`, verify:0, tree aa11, evidence evidence-0): 1 failing test',
          '- lint (`bun run lint`, verify:0, tree aa11, evidence evidence-2)',
          '  Failing tests:',
          '  - a',
          '  - b'
        ].join('\n')
      )
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('names the failing tests of two checks of one name that run different commands', () =>
    Effect.gen(function* () {
      const other = { ...failedCheck, evidenceId: 'evidence-0', command: 'bun run test:all', failedTests: ['b > adds'] }
      const { call } = checkTools(yield* tempRoot, undefined, [failedCheck, other])
      const shown = textOf(yield* call('check_output'))

      expect(shown).toContain('- sum.test.ts > adds')
      expect(shown).toContain('- b > adds')
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('keeps the list to what a harness shows, naming every check it can', () =>
    Effect.gen(function* () {
      const failedTests = Array.from({ length: 50 }, (_, index) => `${index} ${'x'.repeat(290)}`)

      const checks = Array.from({ length: 300 }, (_, index) => ({
        ...failedCheck,
        evidenceId: `evidence-${index}`,
        name: index === 1 ? 'second' : `test-${index}`,
        failedTests
      }))

      const shown = textOf(yield* checkTools(yield* tempRoot, undefined, checks).call('check_output'))

      expect(shown.length).toBeLessThan(21_000)
      expect(shown).toContain('evidence evidence-1): 50 failing tests')
      expect(shown).toMatch(/\d+ older failed checks are left out\.$/u)
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('reads an older failure of a check by its evidence id, and the newest by its name', () =>
    Effect.gen(function* () {
      const older = { ...failedCheck, evidenceId: 'evidence-0' }
      const { call, requests } = checkTools(yield* tempRoot, undefined, [failedCheck, older])

      yield* call('check_output', { check: 'evidence-0' })
      yield* call('check_output', { check: 'test' })

      expect(requests.flatMap(request => /checks\/(.+)\/output$/u.exec(request.url)?.[1] ?? [])).toEqual([
        'evidence-0',
        'evidence-1'
      ])
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect(
    'reads the whole log on the step credential, and never shows or sends its presigned URL the credential',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const tmp = yield* tempRoot
        const log = ` FAIL  sum.test.ts > adds\n${'still printing\n'.repeat(5_000)}exited with code 1\n`
        const { call, requests } = checkTools(tmp, new Response(log))

        const shown = textOf(yield* call('check_output', { check: 'test' }))
        const path = /at (\S+\.log)/u.exec(shown)?.[1] ?? ''

        expect(path.startsWith(tmp)).toBe(true)
        expect(yield* fs.readFileString(path)).toBe(log)
        expect(shown).toContain('sum.test.ts > adds')
        expect(shown.endsWith('exited with code 1\n')).toBe(true)
        expect(shown.length).toBeLessThan(30_000)
        expect(shown).not.toContain('presigned')
        expect(
          requests.map(request => [request.url, request.headers.get('x-kitman-step-credential') === credential])
        ).toEqual([
          ['https://kitman.test/v1/step-attempts/attempt-1/checks', true],
          ['https://kitman.test/v1/step-attempts/attempt-1/checks/evidence-1/output', true],
          [logUrl, false]
        ])
      }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('saves the log in its StepAttempt’s log directory, leaving the agent’s temp directory untouched', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const agentTmp = yield* tempRoot
      const logDir = `${yield* tempRoot}/attempt/tmp`
      const { call } = checkTools(agentTmp, new Response('exited with code 1\n'), [failedCheck], logDir)

      const shown = textOf(yield* call('check_output', { check: 'test' }))
      const path = /at (\S+\.log)/u.exec(shown)?.[1] ?? ''

      expect(path.startsWith(`${logDir}/`)).toBe(true)
      expect(yield* fs.readFileString(path)).toBe('exited with code 1\n')
      expect(yield* fs.readDirectory(agentTmp)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('saves a log Kitman stored as zstd as the text it holds', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const output = 'FAIL src/run-files.test.ts\nexited with code 1\n'

      const stored = yield* Stream.runCollect(
        makeCompression().zstd.compressFramed({ frameBytes: 16 })(Stream.make(new TextEncoder().encode(output)))
      )

      const { call } = checkTools(yield* tempRoot, new Response(new Blob(stored.map(frame => frame.slice()))), [
        failedCheck
      ])

      const shown = textOf(yield* call('check_output', { check: 'test' }))
      const path = /at (\S+\.log)/u.exec(shown)?.[1] ?? ''

      expect(yield* fs.readFileString(path)).toBe(output)
      expect(shown).toContain('exited with code 1')
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('gives the end of the output, and says so, when the log is gone or storage refuses it', () =>
    Effect.gen(function* () {
      const tmp = yield* tempRoot

      for (const log of [undefined, new Response(null, { status: 403 })]) {
        const shown = textOf(yield* checkTools(tmp, log).call('check_output', { check: 'test' }))

        expect(shown).toContain('only the end of its output is left')
        expect(shown).toContain('error: script "test:suites" exited with code 1')
      }
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('says why Kitman did not keep the log, and when it holds none of the output', () =>
    Effect.gen(function* () {
      const logMissing = "Kitman did not keep its log: Over the Workspace's 10 GiB in all: it would hold 10 GiB."
      const tmp = yield* tempRoot

      expect(
        textOf(
          yield* checkTools(tmp, undefined, [failedCheck], undefined, { logMissing }).call('check_output', {
            check: 'test'
          })
        )
      ).toContain(
        `${logMissing} So only the end of its output is left:\nerror: script "test:suites" exited with code 1`
      )
      expect(
        textOf(
          yield* checkTools(tmp, undefined, [failedCheck], undefined, { logMissing, outputTail: '' }).call(
            'check_output',
            {
              check: 'test'
            }
          )
        )
      ).toContain(`${logMissing} Kitman holds none of its output.`)
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('names the failed checks when asked for one that did not fail', () =>
    Effect.gen(function* () {
      const result = yield* checkTools(yield* tempRoot, undefined).call('check_output', { check: 'lint' })

      expect(result.isError).toBe(true)
      expect(textOf(result)).toBe('No failed check is named lint. Failed checks: test.')
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )
})

const sha256Of = (bytes: Uint8Array) => {
  const hash = sha256Hasher()
  hash.update(bytes)

  return hash.digest('hex')
}

const fileUrl = 'https://storage.kitman.test/file?signature=presigned'

/** The tools of a Step whose Kitman holds `stored` as a Run File described by `set`. */
const fileTools = (logDir: string, stored: Uint8Array<ArrayBuffer>, set: JsonObject) =>
  tools(
    request =>
      request.url === fileUrl
        ? new Response(stored)
        : Response.json({
            file: {
              id: 'file-1',
              runId: 'run-0',
              step: 'design',
              madeBy: 'agent',
              kind: 'other',
              byteSize: stored.byteLength,
              sha256: sha256Of(stored),
              status: 'available',
              createdAt: '2026-12-23T12:00:00.000Z',
              ...set
            },
            url: fileUrl,
            expiresAt: '2026-12-23T12:15:00.000Z'
          }),
    ['/workspace', '/tmp'],
    undefined,
    undefined,
    logDir
  )

const savedPath = (result: CallToolResult) => {
  const saved = decodeJsonStringSync(textOf(result))

  return RuntimeType.isJsonObject(saved) && RuntimeType.isString(saved.path) ? saved.path : ''
}

const savedBytes = (path: string) =>
  Effect.map(
    FileSystem.FileSystem.use(fs => fs.readFile(path)),
    bytes => new Uint8Array(bytes)
  )

const utf8 = (value: string) => new TextEncoder().encode(value)

describe('run_file', () => {
  const page = utf8('<!doctype html><title>Settings</title>')

  for (const { name, contentType, stored } of [
    { name: 'design.html', contentType: 'text/html', stored: page },
    { name: 'after.png', contentType: 'image/png', stored: png }
  ])
    it.effect(`saves ${name} with the same bytes under the Step’s temp directory, answering no contents`, () =>
      Effect.gen(function* () {
        const logDir = `${yield* tempRoot}/attempt/tmp`
        const { call, requests } = fileTools(logDir, stored, { name, contentType, caption: 'The settings page' })

        const result = yield* call('run_file', { id: 'file-1' })
        const path = savedPath(result)

        expect(path.startsWith(`${logDir}/`)).toBe(true)
        expect(path.endsWith(`/${name}`)).toBe(true)
        expect(yield* savedBytes(path)).toEqual(stored)
        expect(result.structuredContent).toEqual({
          path,
          contentType,
          size: stored.byteLength,
          caption: 'The settings page'
        })
        expect(decodeJsonStringSync(textOf(result))).toEqual(result.structuredContent)
        expect(
          requests.map(request => [request.url, request.headers.get('x-kitman-step-credential') === credential])
        ).toEqual([
          ['https://kitman.test/v1/step-attempts/attempt-1/files/file-1', true],
          [fileUrl, false]
        ])
      }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
    )

  it.effect('decompresses a file Kitman stored as zstd, and leaves a zstd archive as it was made', () =>
    Effect.gen(function* () {
      const tmp = yield* tempRoot
      const notes = utf8('The plan.\nThe tickets.\n')

      const frames = yield* Stream.runCollect(
        makeCompression().zstd.compressFramed({ frameBytes: 8 })(Stream.make(notes))
      )

      const stored = new Uint8Array(
        yield* Effect.promise(() => new Blob(frames.map(frame => frame.slice())).arrayBuffer())
      )

      const text = yield* fileTools(tmp, stored, {
        name: 'notes.txt',
        contentType: 'text/plain',
        encoding: 'zstd',
        contentBytes: notes.byteLength
      }).call('run_file', { id: 'file-1' })

      expect(yield* savedBytes(savedPath(text))).toEqual(notes)
      expect(text.structuredContent).toMatchObject({ size: notes.byteLength })

      const archive = yield* fileTools(tmp, stored, { name: 'trace.zst', contentType: 'application/zstd' }).call(
        'run_file',
        { id: 'file-1' }
      )

      expect(yield* savedBytes(savedPath(archive))).toEqual(stored)
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('keeps a file whose name holds a path inside the directory it saves to', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* tempRoot
      const logDir = `${root}/attempt/tmp`

      for (const [name, saved] of [
        ['../../../escaped.html', 'escaped.html'],
        ['pages/settings.html', 'settings.html'],
        ['..', 'file-1'],
        ['pages/', 'pages'],
        [`${'é'.repeat(200)}.html`, 'file-1.html']
      ] as const) {
        const path = savedPath(
          yield* fileTools(logDir, page, { name, contentType: 'text/html' }).call('run_file', { id: 'file-1' })
        )

        expect(path.startsWith(`${logDir}/`)).toBe(true)
        expect(path.split('/').slice(-1)).toEqual([saved])
        expect(yield* savedBytes(path)).toEqual(page)
      }

      expect(yield* fs.readDirectory(root)).toEqual(['attempt'])
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('leaves nothing behind when the download is not the file Kitman checked', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const tmp = yield* tempRoot

      const result = yield* fileTools(tmp, page, {
        name: 'design.html',
        contentType: 'text/html',
        sha256: 'a'.repeat(64)
      }).call('run_file', { id: 'file-1' })

      expect(result.isError).toBe(true)
      expect(textOf(result)).toBe('The download of design.html does not match the file Kitman holds; try again.')
      expect(yield* fs.readDirectory(tmp)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('answers a refusal in Kitman’s own words', () =>
    Effect.gen(function* () {
      const message = "The file expired with the Workspace's retention for Run Files."

      const { call } = tools(
        () => Response.json({ error: { code: 'run_file_unavailable', message } }, { status: 409 }),
        ['/workspace', '/tmp']
      )

      const result = yield* call('run_file', { id: 'file-1' })

      expect(result.isError).toBe(true)
      expect(textOf(result)).toBe(message)
    })
  )

  it.effect('asks for an id without asking Kitman', () =>
    Effect.gen(function* () {
      const { call, requests } = fileTools('/tmp', page, {})

      expect((yield* call('run_file')).isError).toBe(true)
      expect(requests).toEqual([])
    })
  )
})

describe('the subscription login of the Harness', () => {
  const login = 'sk-ant-oat01-a-login-of-the-owner-0123456789'
  const loginInBase64 = 'c2stYW50LW9hdDAxLWEtbG9naW4tb2YtdGhlLW93bmVyLTAxMjM0NTY3ODk='

  const withLogin = (content: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { workspace, tmp } = yield* directories
      const loginFile = `${yield* fs.makeTempDirectoryScoped()}/claude.json`
      yield* fs.writeFileString(loginFile, content)

      const made = tools(
        request =>
          request.url.endsWith('/output')
            ? Response.json({ status: 'accepted' })
            : request.url.endsWith('/complete')
              ? Response.json({ ...slot.file, status: 'available' })
              : request.method === 'PUT'
                ? new Response(null, { status: 200 })
                : Response.json({ file: { id: 'file-log', kind: 'text' }, upload: slot.upload }),
        [workspace, tmp],
        undefined,
        undefined,
        undefined,
        undefined,
        loginFile
      )

      return { ...made, workspace }
    })

  const setupToken = encodeUnknownJsonStringSync({ kind: 'setup_token', token: login })

  const told = (requests: readonly Request[]) => requests.filter(({ url }) => url.endsWith('/session-updates'))

  it.effect('is removed from a Run File in its base64 form, and the owner is told once', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { call, requests, workspace } = yield* withLogin(setupToken)
      yield* fs.writeFileString(`${workspace}/diag.log`, `before ${loginInBase64} after`)

      yield* call('attach_file', { path: 'diag.log' })
      yield* call('attach_file', { path: 'diag.log' })

      const uploaded = requests.find(({ method }) => method === 'PUT')

      const bytes = new Uint8Array(
        yield* Effect.promise(() => uploaded?.arrayBuffer() ?? Promise.resolve(new ArrayBuffer(0)))
      )

      expect(new TextDecoder().decode(yield* makeCompression().zstd.decompress(bytes))).toBe(
        'before [login removed] after'
      )
      expect(told(requests)).toHaveLength(1)
      expect(yield* Effect.promise(() => told(requests)[0]?.json() ?? Promise.resolve())).toMatchObject({
        loginFound: true,
        content: expect.stringMatching(/revoke/iu)
      })
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('is removed from the Output', () =>
    Effect.gen(function* () {
      const { call, requests } = yield* withLogin(setupToken)

      yield* call('submit_output', {
        output: { summary: `I used ${login}`, url: `?q=${loginInBase64.replace('=', '%3D')}` }
      })

      expect(requests.map(({ url }) => url.split('/').at(-1))).toEqual(['session-updates', 'output'])
      expect(yield* Effect.promise(() => requests[1]?.json() ?? Promise.resolve())).toEqual({
        output: { summary: 'I used [login removed]', url: '?q=[login removed]' }
      })
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('has nothing sent while it cannot be read', () =>
    Effect.gen(function* () {
      const { call, requests } = yield* withLogin('')
      const result = yield* call('submit_output', { output: { summary: 'Done' } })

      expect(result.isError).toBe(true)
      expect(requests).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )
})

describe('attach_file', () => {
  it.effect('refuses a path outside the workspace and temp directory without asking Kitman', () =>
    Effect.gen(function* () {
      const { workspace, tmp, outside } = yield* directories
      const { call, requests } = tools(() => Response.json(slot), [workspace, tmp])

      for (const path of ['../outside/secret.png', `${outside}/secret.png`, 'link.png']) {
        const result = yield* call('attach_file', { path, caption: 'After' })

        expect(result.isError).toBe(true)
        expect(result.content).toEqual([
          { type: 'text', text: `${path} is outside your workspace and temp directory; attach only files from there.` }
        ])
      }

      expect(requests).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('hashes the file, uploads it straight to storage and keeps it on the Run', () =>
    Effect.gen(function* () {
      const { workspace, tmp } = yield* directories

      const { call, requests } = tools(
        request =>
          request.url.endsWith('/complete')
            ? Response.json({ ...slot.file, status: 'available' })
            : request.method === 'PUT'
              ? new Response(null, { status: 200 })
              : Response.json(slot),
        [workspace, tmp]
      )

      const result = yield* call('attach_file', { path: 'after.png', caption: 'After the fix' })

      expect(result.structuredContent).toEqual({ runFile: 'file-1', kind: 'image' })
      expect(requests.map(request => `${request.method} ${request.url}`)).toEqual([
        'POST https://kitman.test/v1/step-attempts/attempt-1/files',
        'PUT https://storage.kitman.test/upload',
        'POST https://kitman.test/v1/step-attempts/attempt-1/files/file-1/complete'
      ])
      expect(yield* Effect.promise(() => requests[0]?.json() ?? Promise.resolve())).toEqual({
        name: 'after.png',
        caption: 'After the fix',
        contentType: 'image/png',
        byteSize: 9,
        // sha256 of the nine bytes above.
        sha256: '275f1bcbbb585c71e3b2184304eccfa0e37de92022ca3b6f4e9c10df32318d85'
      })
      expect(
        new Uint8Array(yield* Effect.promise(() => requests[1]?.arrayBuffer() ?? Promise.resolve(new ArrayBuffer(0))))
      ).toEqual(png)

      const fromTmp = yield* call('attach_file', { path: `${tmp}/trace.png` })

      expect(fromTmp.isError).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('reports a refused file with the reason and the limit', () =>
    Effect.gen(function* () {
      const { workspace, tmp } = yield* directories

      const { call } = tools(
        () =>
          Response.json(
            { error: { code: 'run_file_too_large', message: 'The file is 9 bytes; a Run File holds at most 4' } },
            { status: 422 }
          ),
        [workspace, tmp]
      )

      const result = yield* call('attach_file', { path: 'after.png' })

      expect(result.isError).toBe(true)
      expect(result.content).toEqual([
        {
          type: 'text',
          text: 'Kitman did not keep after.png (too_large): The file is 9 bytes; a Run File holds at most 4'
        }
      ])
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('compresses a text log with framed zstd before uploading', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { workspace, tmp } = yield* directories
      const raw = Array.from({ length: 400 }, (_, i) => `line ${i} repeated diagnostic payload for zstd`).join('\n')
      yield* fs.writeFileString(`${workspace}/diag.log`, raw)

      const slot = {
        file: { id: 'file-log', kind: 'text' },
        upload: { kind: 'single', url: 'https://storage.kitman.test/upload-log' }
      }

      const { call, requests } = tools(
        request =>
          request.url.endsWith('/complete')
            ? Response.json({ id: 'file-log', kind: 'text', status: 'available' })
            : request.method === 'PUT'
              ? new Response(null, { status: 200 })
              : Response.json(slot),
        [workspace, tmp]
      )

      const result = yield* call('attach_file', { path: 'diag.log' })

      expect(result.structuredContent).toEqual({ runFile: 'file-log', kind: 'text' })

      const slotBody = yield* Effect.promise(() => requests[0]?.json() ?? Promise.resolve())

      expect(slotBody).toMatchObject({ encoding: 'zstd', contentBytes: Buffer.byteLength(raw) })
      expect(
        RuntimeType.isJsonObject(slotBody) && RuntimeType.isNumber(slotBody.byteSize) ? slotBody.byteSize : Infinity
      ).toBeLessThan(Buffer.byteLength(raw) / 5)
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )
})

describe('search_run_files and test_failures', () => {
  it.effect('search_run_files passes query and filters to the step attempt search endpoint', () =>
    Effect.gen(function* () {
      const payload = {
        matches: [
          {
            file: {
              id: 'file-1',
              runId: 'run-1',
              name: 'platform-quality.log',
              step: 'verify:1',
              verificationAttempt: 2,
              madeBy: 'check',
              contentType: 'text/x-log',
              byteSize: 1024,
              createdAt: '2026-12-18T10:00:00.000Z'
            },
            run: { id: 'run-1', loopId: 'build', status: 'completed', taskKey: 'KIT-1004' },
            check: { name: 'platform:quality', status: 'failed', evidenceId: 'ev-1' },
            lineNumber: 12,
            byteOffset: 240,
            line: 'Error: boom',
            link: '/runs/run-1?tab=files&file=file-1&line=12&offset=240'
          }
        ],
        filesScanned: 2,
        hasMore: false
      }

      const { call, requests } = tools(() => Response.json(payload))

      const result = yield* call('search_run_files', {
        q: 'Error: .*',
        mode: 'regex',
        task: 'KIT-1004',
        check: 'platform:quality',
        status: 'failed',
        limit: 25
      })

      expect(result.structuredContent).toEqual(payload)
      expect(encodeUnknownJsonStringSync(result.content)).toContain('platform-quality.log:12, try 2 (')
      const url = new URL(requests[0]?.url ?? 'https://invalid.test')

      expect(url.pathname).toBe('/v1/step-attempts/attempt-1/run-files/search')
      expect(url.searchParams.get('q')).toBe('Error: .*')
      expect(url.searchParams.get('mode')).toBe('regex')
      expect(url.searchParams.get('task')).toBe('KIT-1004')
      expect(url.searchParams.get('check')).toBe('platform:quality')
      expect(url.searchParams.get('status')).toBe('failed')
      expect(url.searchParams.get('limit')).toBe('25')
    })
  )

  it.effect('test_failures queries aggregated check test failures through the step attempt endpoint', () =>
    Effect.gen(function* () {
      const payload = {
        failures: [
          {
            testName: 'auth > refreshes expired token',
            checkName: 'test',
            failureCount: 4,
            runCount: 3,
            firstFailedAt: '2026-12-15T08:00:00.000Z',
            lastFailedAt: '2026-12-18T10:00:00.000Z',
            latestRunId: 'run-9',
            latestLink: '/runs/run-9?tab=files&file=junit-9',
            recent: []
          }
        ],
        totalRuns: 3
      }

      const { call, requests } = tools(() => Response.json(payload))

      const result = yield* call('test_failures', { task: 'KIT-1004', check: 'test', test: 'token', limit: 10 })

      expect(result.structuredContent).toEqual(payload)
      const url = new URL(requests[0]?.url ?? 'https://invalid.test')

      expect(url.pathname).toBe('/v1/step-attempts/attempt-1/test-failures')
      expect(url.searchParams.get('task')).toBe('KIT-1004')
      expect(url.searchParams.get('check')).toBe('test')
      expect(url.searchParams.get('test')).toBe('token')
      expect(url.searchParams.get('limit')).toBe('10')
    })
  )
})

describe('skills', () => {
  const skillsDir = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-skills-' })

    for (const [name, description] of [
      ['effect-ts', 'Use for Effect 4 work.'],
      ['postgres-drizzle', 'Write PostgreSQL schemas with Drizzle.']
    ]) {
      yield* fs.makeDirectory(`${root}/${name}/references`, { recursive: true })
      yield* fs.writeFileString(
        `${root}/${name}/SKILL.md`,
        `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nThe body of ${name}.\n`
      )
    }

    return root
  })

  const text = (result: CallToolResult) =>
    result.content.map(part => (part.type === 'text' ? part.text : '')).join('\n')

  const scopeTasksLine = /^- scope-tasks: .+$/mu

  it.effect('lists first the skills that fit the checkout', () =>
    Effect.gen(function* () {
      const { call } = tools(() => Response.json({}), undefined, yield* skillsDir, ['postgres-drizzle'])

      expect(text(yield* call('skills'))).toMatch(
        /^- postgres-drizzle: Write PostgreSQL schemas with Drizzle\.\n- effect-ts: Use for Effect 4 work\.\n- scope-tasks: .+$/u
      )
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('lists the skills a Step can load, each with its description', () =>
    Effect.gen(function* () {
      const { call } = tools(() => Response.json({}), undefined, yield* skillsDir)

      expect(text(yield* call('skills'))).toMatch(
        /^- effect-ts: Use for Effect 4 work\.\n- postgres-drizzle: Write PostgreSQL schemas with Drizzle\.\n- scope-tasks: .+$/u
      )
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('loads a skill once, answers a second load with a stub, and loads it again on reload', () =>
    Effect.gen(function* () {
      const dir = yield* skillsDir
      const { call } = tools(() => Response.json({}), undefined, dir)
      const first = text(yield* call('skills', { name: 'effect-ts' }))

      expect(first).toContain('The body of effect-ts.')
      expect(first).toContain(`${dir}/effect-ts`)
      expect(text(yield* call('skills', { name: 'effect-ts' }))).toBe(
        'effect-ts is already in your context; call again with reload: true if compaction removed it.'
      )
      expect(text(yield* call('skills', { name: 'effect-ts', reload: true }))).toContain('The body of effect-ts.')

      // A restarted server starts with nothing loaded.
      expect(
        text(yield* tools(() => Response.json({}), undefined, dir).call('skills', { name: 'effect-ts' }))
      ).toContain('The body of effect-ts.')
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('refuses a name that is not a loadable skill, and says how to list them', () =>
    Effect.gen(function* () {
      const { call } = tools(() => Response.json({}), undefined, yield* skillsDir)

      for (const name of ['nuxt', '../effect-ts']) {
        const result = yield* call('skills', { name })

        expect(result.isError).toBe(true)
        expect(text(result)).toBe(`No loadable skill is named ${name}; call skills with no name to list them.`)
      }
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it('declares no output schema, so a Harness shows the skill as text', () => {
    expect(tools(() => Response.json({})).options.get('skills')?.outputSchema).toBeUndefined()
  })

  it.effect('loads how to scope a Task on a Step whose Kits have no skill to load', () =>
    Effect.gen(function* () {
      const { call } = tools(() => Response.json({}))

      expect(text(yield* call('skills'))).toMatch(scopeTasksLine)
      expect(text(yield* call('skills', { name: 'scope-tasks' }))).toContain('one Promise')
      expect(text(yield* call('skills', { name: 'scope-tasks' }))).toContain('already in your context')
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect("loads a Kit's own scope-tasks in place of Kitman's", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* skillsDir
      yield* fs.makeDirectory(`${dir}/scope-tasks`)
      yield* fs.writeFileString(
        `${dir}/scope-tasks/SKILL.md`,
        '---\nname: scope-tasks\ndescription: How this Team scopes.\n---\n\nOur own rules.\n'
      )
      const { call } = tools(() => Response.json({}), undefined, dir)

      expect(text(yield* call('skills')).match(/scope-tasks/gu)).toHaveLength(1)
      expect(text(yield* call('skills', { name: 'scope-tasks' }))).toContain('Our own rules.')
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )
})

describe("a PM's shape Step", () => {
  const visionId = 'vision-1'

  const grounds = {
    vision: { id: visionId, name: 'Calm delivery', status: 'active' },
    measures: [{ id: 'measure-1', name: 'Build finish rate', unit: '%', direction: 'up', target: 95, values: [] }],
    missions: [],
    proposals: [],
    teams: [{ id: 'team-1', name: 'Kitman' }],
    at: '2026-12-11T09:00:00.000Z'
  }

  const visionCanceled = {
    sequence: 501,
    id: 'canceled',
    type: 'vision.status_changed',
    occurredAt: '2026-12-11T10:00:00.000Z',
    correlation: { visionId },
    data: { visionId, from: 'active', to: 'canceled' }
  }

  /** Each kind of data a PM ranks Missions by, as its prompt names it and as a tool that reads it would. */
  const rankingData = [
    { kind: 'Runs and Builds with their spend', prompted: /Runs and Builds/u, served: /spend|spent|cost/iu },
    { kind: 'open Bug Tasks', prompted: /Bug Tasks/u, served: /bug/iu },
    { kind: 'Firewatch Runs', prompted: /Firewatch Runs/u, served: /firewatch/iu },
    { kind: 'Releases', prompted: /Releases/u, served: /release/iu },
    { kind: 'Tasks in no Mission', prompted: /Tasks in no Mission/u, served: /mission/iu },
    { kind: "the owner's Inbox", prompted: /Inbox/u, served: /inbox/iu }
  ]

  it.effect('is served a read-only tool for each kind of data its prompt says to read with the Kitman MCP', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(pm, {
        input: { visionId },
        recordedEvents: [visionCanceled],
        hostSteps: { missions: { missions: [], cursor: 100 }, 'shape_context:start': grounds },
        outputs: { 'shape:start': { entries: [] } }
      })

      const prompt = ran.agentLaunches.find(launch => launch.step === 'shape:start')?.prompt ?? ''

      const readers = [...tools(() => Response.json({})).options].flatMap(
        ([name, { description, inputSchema, annotations }]) =>
          annotations?.readOnlyHint === true ? [JSON.stringify({ name, description, inputSchema })] : []
      )

      const unprompted = rankingData.filter(({ prompted }) => !prompted.test(prompt))
      const unreadable = rankingData.filter(({ served }) => !readers.some(reader => served.test(reader)))

      expect(unprompted.map(({ kind }) => kind)).toEqual([])
      expect(unreadable.map(({ kind }) => kind)).toEqual([])
    })
  )

  it.effect('names no read its tool does not serve, and only ever asks Kitman for one', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(pm, {
        input: { visionId },
        recordedEvents: [visionCanceled],
        hostSteps: { missions: { missions: [], cursor: 100 }, 'shape_context:start': grounds },
        outputs: { 'shape:start': { entries: [] } }
      })

      const prompt = ran.agentLaunches.find(launch => launch.step === 'shape:start')?.prompt ?? ''
      const listed = prompt.split('## Read')[1]?.split('## Answer')[0] ?? ''
      const named = [...listed.matchAll(/^- (\w+): /gmu)].map(([, read]) => read ?? '')
      const page = { read: 'runs', total: 0, items: [] }
      const { options, call, requests } = tools(() => Response.json(page))
      const schema = jsonText(options.get('vision_record')?.inputSchema)

      expect(named.length).toBeGreaterThan(0)

      for (const read of named) {
        expect(schema).toContain(`"${read}"`)

        const result = yield* call('vision_record', { read, limit: 5, cursor: 'next page' })

        expect(result.isError).not.toBe(true)
        expect(result.structuredContent).toEqual(page)
        expect(result.content).toEqual([{ type: 'text', text: jsonText(page) }])
      }

      expect(requests.map(({ method, url }) => [method, new URL(url).pathname.split('/').at(-1)])).toEqual(
        named.map(() => ['GET', 'vision-record'])
      )
      expect(new URL(requests[0]?.url ?? '').searchParams.get('cursor')).toBe('next page')
    }).pipe(Effect.provide(McpPlatformLive))
  )
})

describe('withdraw_question', () => {
  it.effect('POSTs to /questions/:questionId/withdraw and returns the closed Question', () =>
    Effect.gen(function* () {
      const closed = { id: 'q-1', status: 'no_longer_needed', closedBecause: 'withdrawn' }
      const { call, requests } = tools(() => Response.json(closed))

      const result = yield* call('withdraw_question', { questionId: 'q-1' })

      expect(result.isError).not.toBe(true)
      expect(result.structuredContent).toEqual(closed)
      expect(result.content).toEqual([{ type: 'text', text: 'Question q-1 withdrawn (withdrawn).' }])
      expect(requests.map(({ method, url }) => [method, new URL(url).pathname])).toEqual([
        ['POST', '/v1/step-attempts/attempt-1/questions/q-1/withdraw']
      ])
    }).pipe(Effect.provide(McpPlatformLive))
  )
})

describe('reply_to_question', () => {
  it.effect('POSTs to /questions/:questionId/replies using input questionId and replyMessageId', () =>
    Effect.gen(function* () {
      const stored = {
        id: 'msg-reply-1',
        questionId: 'q-1',
        author: { kind: 'asker', runId: 'run-1', stepKey: 'implement' },
        words: 'Tablets use two columns.',
        createdAt: '2026-12-30T00:00:00.000Z'
      }

      const { call, requests } = tools(
        () => Response.json(stored),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          questionId: 'q-1',
          replyMessageId: 'person-msg-1'
        }
      )

      const result = yield* call('reply_to_question', { words: 'Tablets use two columns.' })

      expect(result.isError).not.toBe(true)
      expect(result.structuredContent).toEqual(stored)
      expect(result.content).toEqual([{ type: 'text', text: 'Reply recorded on Question q-1. Your turn is ending.' }])
      expect(requests.map(({ method, url }) => [method, new URL(url).pathname])).toEqual([
        ['POST', '/v1/step-attempts/attempt-1/questions/q-1/replies']
      ])
      expect(yield* Effect.promise(() => requests[0]?.json() ?? Promise.resolve(undefined))).toEqual({
        words: 'Tablets use two columns.',
        idempotencyKey: 'reply:person-msg-1'
      })
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('forwards an optional draft and reports the drafted option id', () =>
    Effect.gen(function* () {
      const draft = { label: 'Behind flag', consequence: 'Ships behind a feature flag.' }

      const stored = {
        id: 'msg-reply-2',
        questionId: 'q-1',
        author: { kind: 'asker', runId: 'run-1', stepKey: 'implement' },
        words: 'Added that option.',
        draftedOptionId: 'draft-1',
        createdAt: '2026-12-30T00:00:00.000Z'
      }

      const { call, requests } = tools(
        () => Response.json(stored),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          questionId: 'q-1',
          replyMessageId: 'person-msg-2'
        }
      )

      const result = yield* call('reply_to_question', { words: 'Added that option.', draft })

      expect(result.isError).not.toBe(true)
      expect(result.content).toEqual([
        { type: 'text', text: 'Reply recorded on Question q-1 with drafted option draft-1. Your turn is ending.' }
      ])
      expect(yield* Effect.promise(() => requests[0]?.json() ?? Promise.resolve(undefined))).toEqual({
        words: 'Added that option.',
        draft,
        idempotencyKey: 'reply:person-msg-2'
      })
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('refuses blank words or missing questionId', () =>
    Effect.gen(function* () {
      const { call, requests } = tools(() => Response.json({}))

      expect((yield* call('reply_to_question', { words: '   ' })).isError).toBe(true)
      expect((yield* call('reply_to_question', { words: 'Hello' })).isError).toBe(true)
      expect(requests).toHaveLength(0)
    }).pipe(Effect.provide(McpPlatformLive))
  )
})

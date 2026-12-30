import {
  type CheckTestFailuresResult,
  createId,
  isStoredCompressed,
  type NetworkHostRequested,
  OptionDraft,
  type QuestionMessage,
  type QuestionOption,
  readStepDecisionAsk,
  recommendationProblem,
  type RunFileSearchResult,
  splitDecisionProblem,
  splitEntriesProblem,
  answerWords,
  type SplitEntry,
  runFileContentType,
  type RunnerExecutionBackend,
  stepCredentialAttemptId,
  type Question,
  type RunFilePartUrl,
  type RunFileRecord,
  type RunFileUpload,
  revokeLoginAdvice,
  runFileContentBytes,
  runFileTryWords,
  type StepBrief,
  StepDecisionAsk,
  type StepCheckOutput,
  type StepFailedCheck,
  type StepFailedChecks,
  type StepOutputSubmissionResult,
  type StepRunFile,
  VisionRecordKinds,
  type VisionRecordPage,
  visionRecordPageLimit,
  VisionRunOutcomes
} from '@kitman/core'
import { makeCompression, sniffCompression } from '@kitman/core/compression'
import { sha256Hasher } from '@kitman/core/crypto'
import { decodeJsonStringOption, encodeJsonStringSync } from '@kitman/core/json'
import { loginBytesRedaction, loginRedaction, loginTextsIn } from '@kitman/core/login-redaction'
import { jsonSchema } from '@kitman/core/schema'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { CallToolResult } from '@modelcontextprotocol/server'
import * as Data from 'effect/Data'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Stream from 'effect/Stream'
import type { CodeModeToolRegistrar } from './code-mode'
import { scopeTasksSkill } from './code-mode-skills'
import { runMcpEffect, type McpPlatform } from './platform'

/** The agent's StepAttempt: where it reads its brief and submits its Output. */
export type StepToolsInput = {
  readonly apiUrl: string
  readonly stepCredential: string
  /** A tool-less agent's: its brief and its Output, and nothing else. */
  readonly outputOnly?: boolean
  /** What the Step runs in, as its Runner says; only in `vm` can the agent ask for a host. */
  readonly sandbox?: RunnerExecutionBackend
  readonly fetch?: (input: URL, init: RequestInit) => Promise<Response>
  /** How often at most `ask` checks for the answer; 2 seconds by default. */
  readonly answerPollInterval?: Duration.Input
  /** Where `attach_file` may read: the workspace, which a relative path starts from, then the temp directory. */
  readonly fileRoots?: readonly string[]
  /** Where `check_output` and `run_file` save files for the agent to read, owned by its StepAttempt; the temp directory if left out. */
  readonly logDir?: string
  /** Where the Run's Kit skills the Step does not list wait, one directory each, for `skills` to load. */
  readonly skillsDir?: string
  /** The loadable skills that fit the checkout, which `skills` lists first. */
  readonly fittingSkills?: readonly string[]
  /** The subscription login the Harness runs on, which is kept out of what these tools send. */
  readonly loginFile?: string
  /** The open Question whose person reply started this reply turn, if any. */
  readonly questionId?: string
  /** The person's reply message id that started this reply turn, used as the default idempotency key. */
  readonly replyMessageId?: string
}

class StepToolRequestError extends Data.TaggedError('StepToolRequestError')<{ readonly message: string }> {}

const StepCredentialHeader = 'x-kitman-step-credential'

const StepBriefArguments: JsonObject = {
  type: 'object',
  properties: {
    offset: {
      type: 'integer',
      minimum: 0,
      description: 'Where to start reading, in characters; a page that does not finish the brief names the next one.'
    }
  },
  additionalProperties: false
}

/** At most this many characters of a brief come back per step_brief call, continuation line included. */
const briefPageSize = 30_000

/** One page of the prompt from `offset`; the pages, without their continuation lines, join into the prompt. */
const briefPage = (prompt: string, offset: number) => {
  const start = Math.min(Math.max(0, Math.trunc(offset)), prompt.length)

  if (prompt.length - start <= briefPageSize) return prompt.slice(start)

  const continuation = (next: number, left: number) =>
    `\n[brief continues: call step_brief with offset ${next}; ${left} characters left]`

  // Room for the longest continuation line, so a page with its line always fits.
  const end = start + briefPageSize - continuation(prompt.length, prompt.length).length

  return `${prompt.slice(start, end)}${continuation(end, prompt.length - end)}`
}

const SubmitOutputArguments: JsonObject = {
  type: 'object',
  properties: { output: { description: 'Your Output; it must match the JSON Schema in your brief.' } },
  additionalProperties: true
}

/**
 * `{ output: {...} }` alone is the wrapper; any other arguments are the Output itself. So an Output schema whose
 * only top-level field is `output` must still be submitted wrapped.
 */
const submittedOutput = (args: JsonObject): JsonValue => {
  const keys = Object.keys(args)

  return keys.length === 1 && keys[0] === 'output' && RuntimeType.isJsonObject(args.output) ? args.output : args
}

const SessionUpdateArguments: JsonObject = {
  type: 'object',
  properties: {
    kind: { type: 'string', description: 'What this is, such as progress, decision or blocker.' },
    content: { type: 'string', description: 'What you did and what is next, in a few sentences.' }
  },
  required: ['kind', 'content'],
  additionalProperties: false
}

// SAFETY: `jsonSchema` writes plain JSON; the schema is a struct, so it has `properties`.
const decisionProperties = jsonSchema(StepDecisionAsk).properties as Readonly<Record<string, JsonObject>>

const describedArgument = (name: string, description: string): JsonObject => ({
  ...decisionProperties[name],
  description
})

const AskArguments: JsonObject = {
  type: 'object',
  properties: {
    question: describedArgument(
      'question',
      'One question: the context the person needs, then the decision. Put what each choice does in the options, not here.'
    ),
    options: {
      type: 'array',
      items: {
        anyOf: [
          {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'A short slug, unique in the Question; the answer you get back.' },
              label: { type: 'string', description: 'The choice as the person reads it.' },
              consequence: { type: 'string', description: 'What choosing it does, in one or two sentences.' },
              preview: { type: 'object', description: 'One block, as in body, that shows this choice.' },
              action: { type: 'string', description: "The button's words, such as Merge, at most 60 characters." }
            },
            required: ['id', 'label', 'consequence'],
            additionalProperties: false
          },
          { type: 'string' },
          {
            type: 'object',
            properties: { value: { type: 'string' }, description: { type: 'string' } },
            required: ['value'],
            additionalProperties: false
          }
        ]
      },
      description: 'The answers to choose from; leave out only for an answer your answerSchema takes.'
    },
    recommendation: describedArgument(
      'recommendation',
      'What you would pick and why: { option, why }, { value, why } for an answer your answerSchema takes, or { informationOnly: true, why } when you ask for something you cannot guess.'
    ),
    body: describedArgument('body', 'What the person sees beside the question, as typed blocks.'),
    unanswered: describedArgument(
      'unanswered',
      'What happens while nobody answers: { waits: true }, or { applies: option id, on: a future time }.'
    ),
    kind: describedArgument('kind', 'What kind of decision it is, when one fits.'),
    holds: describedArgument('holds', 'Ids of Tasks that wait on the answer.'),
    answerSchema: describedArgument(
      'answerSchema',
      'A JSON Schema for an answer that is not one of the options, such as { "type": "string" } for a name.'
    ),
    humanOnly: {
      type: 'boolean',
      description:
        'Set when only a person may answer it, such as an approval. Kitman also makes a split, or a Question asked after Kitman refused you an operation, human-only.'
    },
    split: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        properties: {
          title: { type: 'string', description: "The new Task's title, at most 240 characters." },
          promise: { type: 'string', description: "The new Task's Promise, in one sentence." },
          criteria: {
            type: 'array',
            minItems: 1,
            items: { type: 'string' },
            description:
              "The Run's Task's acceptance criteria that would move to the new Task, in the Task's exact words."
          }
        },
        required: ['title', 'promise', 'criteria'],
        additionalProperties: false
      },
      description:
        "Asks the person to approve splitting the Run's Task: each entry is one promise that would move to a new Task. Kitman checks it against the Task and shows it to the person. The options must be exactly `split`, labelled Split, and `whole`, labelled Build it whole. Kitman adds a table of the new Tasks, and only a person answers it."
    },
    prompt: {
      type: 'string',
      description: 'Old shape, in place of question: takes the four fields below, not those above.'
    },
    recommended: { type: 'string', description: 'Old shape: the answer you would pick.' },
    recommendationReason: { type: 'string', description: 'Old shape: why you recommend it.' },
    informationOnly: { type: 'boolean', description: 'Old shape: it asks for information you cannot guess.' }
  },
  additionalProperties: false
}

const askExample = (example: JsonObject) => encodeJsonStringSync(example)

/** One of each block kind an ask's body may show, as the tool's description teaches it. */
export const blockExamples: readonly JsonObject[] = [
  { kind: 'image', runFileId: 'file-1', caption: 'The page at 390 px' },
  { kind: 'table', columns: ['Library', 'Size'], rows: [['A', '12 kB']] },
  {
    kind: 'chart',
    type: 'bar',
    unit: 'ms',
    series: [
      {
        name: 'p95',
        points: [
          { x: 'before', y: 480 },
          { x: 'after', y: 210 }
        ]
      }
    ]
  },
  { kind: 'before-after', pairs: [{ target: 'Inbox', variant: 'phone', before: 'file-1', after: 'file-2' }] },
  { kind: 'diff', changeRequestId: 'change-request-1', paths: ['src/inbox.ts'] },
  { kind: 'artifact', runFileId: 'file-3', title: 'Interactive prototype' }
]

const ReplyToQuestionArguments: JsonObject = {
  type: 'object',
  properties: {
    words: {
      type: 'string',
      minLength: 1,
      description: 'Your answer to the person in plain words.'
    },
    draft: {
      // SAFETY: `jsonSchema` writes plain JSON; OptionDraft is a struct schema.
      ...(jsonSchema(OptionDraft) as JsonObject),
      description: 'An optional new option to draft for the person to choose, when the Question accepts drafts.'
    },
    questionId: {
      type: 'string',
      minLength: 1,
      description: 'The open Question to reply to; defaults to the Question whose reply started this turn.'
    }
  },
  required: ['words'],
  additionalProperties: false
}

const AskDescription = [
  'Ask the person who started this Run one question and wait for the answer: the id of the option they pick, or the value your answerSchema takes. It reaches them in their Inbox, the CLI and the Run page. Ask one question at a time. To wait, await this call and nothing else: Kitman may stop you meanwhile, and starts you again in this conversation with the answer. If the call moves to the background, first do the work that does not depend on the answer, then only sleep, in calls that do nothing else and last as long as one call allows, until you are told the answer. Do not poll for it, and do not end your turn.',
  `Example: ${askExample({
    question: 'The old and new layouts both pass. Which ships?',
    options: [
      { id: 'new', label: 'New layout', consequence: 'Every page changes on the next release.' },
      { id: 'old', label: 'Old layout', consequence: 'Nothing changes, and the new one is deleted.' }
    ],
    recommendation: { option: 'new', why: 'It fits a phone without scrolling.' }
  })}`,
  `To ask for a value you cannot guess, such as a name: ${askExample({
    question: 'Which Secret holds the token?',
    answerSchema: { type: 'string' },
    recommendation: { informationOnly: true, why: 'Only you know its name.' }
  })}`,
  'A Question with neither options nor an answerSchema is refused, and so is one without a recommendation.',
  `Show evidence in body rather than describe it. Its blocks, one example per kind:\n${blockExamples.map(askExample).join('\n')}`,
  'A runFileId is the id attach_file returned; an artifact is an HTML file.'
].join('\n')

/** The old shape's `ask` arguments as Kitman takes them: anything malformed is left out, for Kitman to refuse. */
const legacyAskBody = (args: JsonObject) => {
  const options = Array.isArray(args.options)
    ? args.options.flatMap((option: JsonValue): QuestionOption[] => {
        if (RuntimeType.isString(option)) return [option]

        if (!RuntimeType.isJsonObject(option)) return []
        const entry = option

        if (!RuntimeType.isString(entry.value)) return []

        return [
          RuntimeType.isString(entry.description)
            ? { value: entry.value, description: entry.description }
            : { value: entry.value }
        ]
      })
    : undefined

  return {
    prompt: RuntimeType.isString(args.prompt) ? args.prompt : '',
    ...(options === undefined ? undefined : { options }),
    ...(args.freeText === true ? { freeText: true } : undefined),
    ...(RuntimeType.isString(args.recommended) ? { recommended: args.recommended } : undefined),
    ...(RuntimeType.isString(args.recommendationReason)
      ? { recommendationReason: args.recommendationReason }
      : undefined),
    ...(args.informationOnly === true ? { informationOnly: true } : undefined),
    ...(args.humanOnly === true ? { humanOnly: true } : undefined),
    ...(args.split === undefined ? undefined : { split: splitEntries(args.split) })
  }
}

/** A split's entries, a malformed field left blank, for Kitman to refuse rather than to ask a smaller split. */
const splitEntries = (split: JsonValue): SplitEntry[] =>
  Array.isArray(split)
    ? split.map(entry =>
        RuntimeType.isJsonObject(entry)
          ? {
              title: RuntimeType.isString(entry.title) ? entry.title : '',
              promise: RuntimeType.isString(entry.promise) ? entry.promise : '',
              criteria: Array.isArray(entry.criteria) ? entry.criteria.filter(RuntimeType.isString) : []
            }
          : { title: '', promise: '', criteria: [] }
      )
    : []

/** The body an `ask` posts, or why it is not one Kitman takes. */
const askBody = (args: JsonObject): { readonly body: JsonValue } | { readonly refused: string } => {
  if (args.question === undefined && args.prompt !== undefined) {
    const body = legacyAskBody(args)

    const refused =
      recommendationProblem(body) ??
      (body.split === undefined ? undefined : splitEntriesProblem(body.split, body.options, body.freeText))

    return refused === undefined ? { body } : { refused: `Question not asked. ${refused}` }
  }

  const read = readStepDecisionAsk({
    ...args,
    ...(args.split === undefined ? undefined : { split: splitEntries(args.split) })
  })

  if ('rule' in read) return { refused: `Question not asked (${read.rule}). ${read.problem}.` }

  const splitRefused = read.ask.split === undefined ? undefined : splitDecisionProblem(read.ask.split, read.ask)

  return splitRefused === undefined ? { body: read.ask } : { refused: `Question not asked. ${splitRefused}` }
}

/** The answer an agent reads: an option, or the value a structured answer's JSON holds. */
const answerOfQuestion = (question: Question, answer: string): JsonValue => {
  if (question.decision === undefined || question.answerSchema === undefined) return answer

  if (question.decision.options?.some(option => option.id === answer) === true) return answer

  return Option.getOrElse(decodeJsonStringOption(answer), () => answer)
}

const RequestNetworkHostArguments: JsonObject = {
  type: 'object',
  properties: {
    host: {
      type: 'string',
      minLength: 1,
      description:
        'The host as the refusal names it, such as docs.example.com: no scheme or path. `*.example.com` asks for its subdomains, and `:8443` at the end for one port alone.'
    },
    reason: {
      type: 'string',
      minLength: 1,
      maxLength: 1000,
      description: 'What you need from it, for the person who decides, in one or two sentences.'
    }
  },
  required: ['host', 'reason'],
  additionalProperties: false
}

const requestedHostText = (host: string, answer: NetworkHostRequested) => {
  switch (answer.result) {
    case 'requested':
      return `A person is asked to allow ${host}. Do not wait: go on with other work. A note tells you the answer.`
    case 'already_allowed':
      return `You may already reach ${host}. Try it again; a host allowed a moment ago can take a few seconds.`
    case 'blocked':
      return `The ${answer.level === 'team' ? 'Team' : 'Workspace'} blocks ${host}, so nobody was asked. Go on without it.`
    case 'refused':
      return `A person refused ${host} for this Run. Go on without it.`
    case 'not_available':
      return 'This Step cannot ask for a host. Go on without it.'
  }
}

const AttachFileArguments: JsonObject = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'The file, in your workspace or temp directory; relative to the workspace.' },
    caption: { type: 'string', description: 'What a person sees in it, in one sentence.' }
  },
  required: ['path'],
  additionalProperties: false
}

const CheckOutputArguments: JsonObject = {
  type: 'object',
  properties: {
    check: { type: 'string', description: "A failed check's name or evidence id; leave out to list them." }
  },
  additionalProperties: false
}

const RunFileArguments: JsonObject = {
  type: 'object',
  properties: { id: { type: 'string', minLength: 1, description: "The Run File's id." } },
  required: ['id'],
  additionalProperties: false
}

/** The most bytes a file system takes in one name. */
const fileNameBytes = 255

/** The file's own name as one path segment, or its id with the name's extension when that is no usable file name. */
const savedFileName = (file: { readonly id: string; readonly name: string }) => {
  const name = file.name.split(/[\\/]/u).findLast(segment => segment !== '') ?? ''

  if (
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    !/\p{Cc}/u.test(name) &&
    new TextEncoder().encode(name).byteLength <= fileNameBytes
  )
    return name

  return `${file.id}${/\.[a-z0-9]{1,16}$/iu.exec(name)?.[0] ?? ''}`
}

/** How much of a check's log, from its end, comes back with the path of the whole of it. */
const shownLogBytes = 20_000

const listedCharacters = 20_000

const failedTestLines = (check: StepFailedCheck) =>
  check.failedTests === undefined ? [] : ['Failing tests:', ...check.failedTests.map(test => `- ${test}`)]

const checkLine = (check: StepFailedCheck) =>
  `- ${check.name} (\`${check.command}\`, ${check.step}, tree ${check.tree}, evidence ${check.evidenceId})${check.preExisting ? ' also fails where the branch began' : ''}`

const checkLines = (check: StepFailedCheck) =>
  [checkLine(check), ...failedTestLines(check).map(line => `  ${line}`)].join('\n')

const countedCheckLine = (check: StepFailedCheck) => {
  const failing = check.failedTests?.length ?? 0

  return failing === 0 ? checkLine(check) : `${checkLine(check)}: ${failing} failing test${failing === 1 ? '' : 's'}`
}

/** Each check's newest failure with its failing tests and its older ones in a line, as far as `listedCharacters`. */
const checkList = (checks: readonly StepFailedCheck[]) => {
  const listed: string[] = []
  const named = new Set<string>()
  let left = listedCharacters

  for (const check of checks) {
    const key = JSON.stringify([check.name, check.command])
    const line = countedCheckLine(check)
    const lines = named.has(key) ? line : checkLines(check)
    const entry = lines.length <= left ? lines : line

    if (entry.length > left) break
    named.add(key)
    listed.push(entry)
    left -= entry.length
  }

  const unlisted = checks.length - listed.length

  return [
    ...listed,
    ...(unlisted === 0 ? [] : [`${unlisted} older failed check${unlisted === 1 ? ' is' : 's are'} left out.`])
  ].join('\n')
}

const AnyResult: JsonObject = { type: 'object' }

/** A part URL this close to expiry is asked for again before its PUT. */
const partUrlMarginMillis = 60_000

const isPathWithin = (path: Path.Path, root: string, candidate: string) => {
  const remainder = path.relative(root, candidate)

  return remainder !== '..' && !remainder.startsWith(`..${path.sep}`) && !path.isAbsolute(remainder)
}

const failure = (text: string): CallToolResult => ({ content: [{ type: 'text', text }], isError: true })

const text = (value: string): CallToolResult => ({ content: [{ type: 'text', text: value }] })

const SearchRunFilesArguments: JsonObject = {
  type: 'object',
  properties: {
    q: { type: 'string', minLength: 1, description: 'Text or regex pattern to search for across Run Files.' },
    mode: { type: 'string', enum: ['text', 'regex'], description: 'Search mode: literal text (default) or regex.' },
    caseSensitive: { type: 'boolean', description: 'Match case-sensitively (false by default).' },
    task: { type: 'string', description: 'Filter by Task id or key (e.g. KIT-42).' },
    runId: { type: 'string', description: 'Filter by Run id.' },
    loop: { type: 'string', description: 'Filter by Loop id.' },
    check: { type: 'string', description: 'Filter by check name (e.g. test, platform-quality).' },
    status: { type: 'string', description: 'Filter by check status (passed, failed) or Run status.' },
    since: { type: 'string', description: 'Only search files created at or after this ISO timestamp.' },
    until: { type: 'string', description: 'Only search files created at or before this ISO timestamp.' },
    name: { type: 'string', description: 'Filter by substring of the Run File name.' },
    limit: { type: 'integer', minimum: 1, description: 'Maximum matches to return.' },
    cursor: { type: 'string', description: 'Pagination cursor from a previous search.' }
  },
  required: ['q'],
  additionalProperties: false
}

const TestFailuresArguments: JsonObject = {
  type: 'object',
  properties: {
    task: { type: 'string', description: 'Filter by Task id or key.' },
    runId: { type: 'string', description: 'Filter by Run id.' },
    loop: { type: 'string', description: 'Filter by Loop id.' },
    check: { type: 'string', description: 'Filter by check name.' },
    test: { type: 'string', description: 'Filter by substring of the test name.' },
    since: { type: 'string', description: 'Only include failures at or after this ISO timestamp.' },
    until: { type: 'string', description: 'Only include failures at or before this ISO timestamp.' },
    limit: { type: 'integer', minimum: 1, description: 'Maximum failing test summaries to return.' }
  },
  additionalProperties: false
}

const VisionRecordArguments: JsonObject = {
  type: 'object',
  properties: {
    read: {
      type: 'string',
      enum: [...VisionRecordKinds],
      description:
        "What to read. runs: the Vision's Runs and Builds with their failures and spend. bug_tasks: open Bug Tasks. firewatch_runs: Firewatch Runs. releases: Releases. unplanned_tasks: open Tasks in no Mission. inbox: your Delivery Owner's open Inbox items. description, measures, missions and proposals: the Vision's own. teams: the Teams you can name."
    },
    id: {
      type: 'string',
      description: 'One item by its id, with its texts whole; a Task also by its key and a Release by its tag.'
    },
    since: {
      type: 'string',
      description:
        'Only Runs running or ended, Releases published, Tasks created and Inbox items changed at or after this ISO timestamp.'
    },
    outcome: { type: 'string', enum: [...VisionRunOutcomes], description: 'Only Runs with this outcome.' },
    loop: { type: 'string', description: 'Only Runs of this Loop id, such as build.' },
    limit: { type: 'integer', minimum: 1, maximum: visionRecordPageLimit, description: 'Most items to return.' },
    cursor: { type: 'string', description: "The page's `next`, to read the page after it." }
  },
  required: ['read'],
  additionalProperties: false
}

const SkillsArguments: JsonObject = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'The skill to load; leave out to list them.' },
    reload: { type: 'boolean', description: 'Load a skill again that compaction removed from your context.' }
  },
  additionalProperties: false
}

/** The `description` line of a SKILL.md's frontmatter. */
const skillDescription = (skill: string) =>
  /^---\n[\s\S]*?^description:\s*(.+)$[\s\S]*?^---$/mu
    .exec(skill)?.[1]
    ?.trim()
    .replace(/^(['"])(.*)\1$/u, '$2') ?? ''

export function registerStepTools(
  server: CodeModeToolRegistrar,
  adapt: (schema: JsonObject) => object,
  input: StepToolsInput
) {
  const stepAttemptId = stepCredentialAttemptId(input.stepCredential) ?? ''

  const logins = new Set<string>()

  /** Read for each request, as the owner may replace the login meanwhile; the one before is still kept out. */
  const login = Effect.gen(function* () {
    if (input.loginFile === undefined) return loginRedaction([])

    const unread = new StepToolRequestError({
      message: 'Nothing was sent: the subscription login could not be read, so its text could not be looked for.'
    })

    const texts = yield* (yield* FileSystem.FileSystem).readFileString(input.loginFile).pipe(
      Effect.map(loginTextsIn),
      Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed([])),
      Effect.mapError(() => unread)
    )

    if (texts === undefined) return yield* unread

    for (const text of texts) logins.add(text)

    return loginRedaction([...logins])
  })

  let isLoginTold = false

  const tellOfLogin = Effect.suspend(() =>
    isLoginTold
      ? Effect.void
      : post('/session-updates', { kind: 'login_found', content: revokeLoginAdvice, loginFound: true }).pipe(
          Effect.tap(response => Effect.sync(() => (isLoginTold = response.ok))),
          Effect.ignore
        )
  )

  const send = (path: string, body?: JsonValue) =>
    Effect.gen(function* () {
      const { holds, text, json } = yield* login

      if (holds(path) || (body !== undefined && holds(encodeJsonStringSync(body)))) yield* tellOfLogin

      return yield* post(text(path), body === undefined ? undefined : json(body))
    })

  const post = (path: string, body?: JsonValue) =>
    Effect.tryPromise({
      try: () =>
        (input.fetch ?? fetch)(new URL(`/v1/step-attempts/${encodeURIComponent(stepAttemptId)}${path}`, input.apiUrl), {
          method: body === undefined ? 'GET' : 'POST',
          headers: { [StepCredentialHeader]: input.stepCredential, 'content-type': 'application/json' },
          ...(body === undefined ? undefined : { body: encodeJsonStringSync(body) })
        }),
      catch: () => new StepToolRequestError({ message: 'Kitman could not be reached.' })
    })

  /** The route's JSON body, typed by its response contract. */
  const bodyOf = <Body>(response: Response) =>
    Effect.gen(function* () {
      if (!response.ok) {
        const detail = yield* Effect.promise(() => response.text().catch(() => ''))

        return yield* new StepToolRequestError({
          message: `Kitman refused the request (${response.status}): ${detail}`.slice(0, 1_000)
        })
      }

      // SAFETY: each route's response contract is the Body its caller names.
      return (yield* Effect.promise(() => response.json())) as Body
    })

  /** The code and message of a refusal's error body, blank when it has none. */
  const refusalIn = (response: Response) =>
    Effect.map(
      Effect.promise(() => response.json().catch(() => ({}))),
      body => {
        const refused = RuntimeType.isJsonObject(body) && RuntimeType.isJsonObject(body.error) ? body.error : {}

        return {
          code: RuntimeType.isString(refused.code) ? refused.code : '',
          message: RuntimeType.isString(refused.message) ? refused.message : ''
        }
      }
    )

  const request = <Body>(path: string, body?: JsonValue) => Effect.flatMap(send(path, body), bodyOf<Body>)

  const run = (effect: Effect.Effect<CallToolResult, StepToolRequestError, McpPlatform>) =>
    runMcpEffect(effect.pipe(Effect.catch(error => Effect.succeed(failure(error.message)))))

  server.registerTool(
    'step_brief',
    {
      description:
        'Read the brief for the Step you are working on: its instructions, Context Pack and Output schema. A long brief comes in pages; each names the offset of the next.',
      // No output schema: Claude Code shows a tool's structured content in place of its text, and the brief is text.
      inputSchema: adapt(StepBriefArguments),
      annotations: { readOnlyHint: true, idempotentHint: true }
    },
    args =>
      run(
        Effect.map(request<StepBrief>('/brief'), brief =>
          text(briefPage(brief.prompt, RuntimeType.isNumber(args.offset) ? args.offset : 0))
        )
      )
  )

  /** The Question once a person answers it or it is closed with its Run. */
  const closed = (question: Question): Effect.Effect<Question, StepToolRequestError, FileSystem.FileSystem> =>
    Effect.gen(function* () {
      let current = question
      const interval = Duration.fromInputUnsafe(input.answerPollInterval ?? '2 seconds')

      while (current.status === 'open') {
        const asked = yield* Clock.currentTimeMillis

        // Kitman holds the request until the Question closes, for up to 8 s; one that answers sooner is checked again
        // no faster than every interval.
        current = yield* request<Question>(`/questions/${encodeURIComponent(question.id)}?waitSeconds=8`)

        if (current.status === 'open')
          yield* Effect.sleep(
            Duration.max(
              Duration.zero,
              Duration.subtract(interval, Duration.millis((yield* Clock.currentTimeMillis) - asked))
            )
          )
      }

      return current
    })

  server.registerTool(
    'submit_output',
    {
      description:
        'Submit your Output for this Step, once, when you are done. A refused Output can be corrected and submitted one more time; a second refusal waits for a person, whose answer it returns.',
      inputSchema: adapt(SubmitOutputArguments),
      outputSchema: adapt(AnyResult),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
    },
    args =>
      run(
        Effect.flatMap(
          request<StepOutputSubmissionResult>('/output', { output: submittedOutput(args) }),
          (result): Effect.Effect<CallToolResult, StepToolRequestError, FileSystem.FileSystem> => {
            switch (result.status) {
              case 'accepted':
                return Effect.succeed({
                  content: [{ type: 'text', text: 'Output accepted. Your Step is done.' }],
                  structuredContent: result
                })
              case 'rejected':
                return Effect.succeed({
                  ...failure(`Output refused: ${result.message}. Correct it and submit once more.`),
                  structuredContent: result
                })
              case 'failed':
                return Effect.succeed({
                  ...failure(`Output refused again: ${result.message}. The Step has failed; stop working.`),
                  structuredContent: result
                })
              case 'parked':
                return Effect.map(closed(result.question), question => ({
                  ...failure(
                    question.answer === undefined
                      ? `Output refused again: ${result.message}. The Question it put to a person was closed without an answer (${question.status}). Stop working.`
                      : `Output refused again: ${result.message}. Your Step waited for a person, who answered: “${answerWords(question.answer)}” Correct the Output as they say and submit it again; you have one more submission and one repair.`
                  ),
                  structuredContent: { ...result, question }
                }))
            }
          }
        )
      )
  )

  if (input.outputOnly === true) return

  server.registerTool(
    'session_update',
    {
      description:
        'Record a SessionUpdate only before long work that a retry without your conversation would have to redo: what you did and what is next. Never call it just before submit_output.',
      inputSchema: adapt(SessionUpdateArguments),
      outputSchema: adapt(AnyResult),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
    },
    args =>
      run(
        Effect.map(
          request<{ readonly recorded: boolean }>('/session-updates', {
            kind: RuntimeType.isString(args.kind) ? args.kind : 'progress',
            content: RuntimeType.isString(args.content) ? args.content : ''
          }),
          result => ({ content: [{ type: 'text', text: 'SessionUpdate recorded.' }], structuredContent: result })
        )
      )
  )

  const answerOf = (question: Question): Effect.Effect<CallToolResult, StepToolRequestError, FileSystem.FileSystem> =>
    Effect.map(closed(question), current => {
      if (current.answer === undefined)
        return failure(`The Question was closed without an answer (${current.status}). Stop and submit what you have.`)

      const { value, drafted } = current.answer

      const answered = {
        answer: drafted === undefined ? answerOfQuestion(current, value) : { drafted },
        questionId: current.id
      }

      return { content: [{ type: 'text', text: encodeJsonStringSync(answered) }], structuredContent: answered }
    })

  server.registerTool(
    'ask',
    {
      description: AskDescription,
      inputSchema: adapt(AskArguments),
      outputSchema: adapt(AnyResult),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
    },
    args => {
      const asked = askBody(args)

      return 'refused' in asked
        ? run(Effect.succeed(failure(asked.refused)))
        : run(Effect.flatMap(request<Question>('/questions', asked.body), answerOf))
    }
  )

  server.registerTool(
    'reply_to_question',
    {
      description:
        'Answer a person’s reply to your open Question, optionally drafting a new option for them to pick. Calling this records your reply and ends your turn; Kitman parks this Step again until the Question settles or another reply arrives.',
      inputSchema: adapt(ReplyToQuestionArguments),
      outputSchema: adapt(AnyResult),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
    },
    args => {
      const words = RuntimeType.isString(args.words) ? args.words : ''

      if (words.trim() === '') return run(Effect.succeed(failure('words is required.')))

      const questionId =
        RuntimeType.isString(args.questionId) && args.questionId.trim() !== ''
          ? args.questionId.trim()
          : input.questionId

      if (questionId === undefined || questionId === '')
        return run(Effect.succeed(failure('No open Question reply turn is active; pass questionId.')))

      const idempotencyKey =
        input.replyMessageId !== undefined ? `reply:${input.replyMessageId}` : `reply:${createId()}`

      const body: JsonObject = {
        words,
        ...(args.draft === undefined ? undefined : { draft: args.draft }),
        idempotencyKey
      }

      return run(
        Effect.map(request<QuestionMessage>(`/questions/${encodeURIComponent(questionId)}/replies`, body), message => ({
          content: [
            {
              type: 'text',
              text:
                message.draftedOptionId === undefined
                  ? `Reply recorded on Question ${message.questionId}. Your turn is ending.`
                  : `Reply recorded on Question ${message.questionId} with drafted option ${message.draftedOptionId}. Your turn is ending.`
            }
          ],
          structuredContent: message
        }))
      )
    }
  )

  server.registerTool(
    'withdraw_question',
    {
      description:
        'Withdraw an open Question you asked when its answer is no longer needed. A Question of another Run is refused.',
      inputSchema: adapt({
        type: 'object',
        properties: {
          questionId: { type: 'string', minLength: 1, description: 'The id of the open Question to withdraw.' }
        },
        required: ['questionId'],
        additionalProperties: false
      }),
      outputSchema: adapt(AnyResult),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
    },
    args => {
      const questionId = RuntimeType.isString(args.questionId) ? args.questionId.trim() : ''

      if (questionId === '') return run(Effect.succeed(failure('questionId is required.')))

      return run(
        Effect.map(request<Question>(`/questions/${encodeURIComponent(questionId)}/withdraw`, {}), question => ({
          content: [
            {
              type: 'text',
              text:
                question.status === 'no_longer_needed'
                  ? `Question ${question.id} withdrawn (${question.closedBecause ?? 'withdrawn'}).`
                  : `Question ${question.id} was already ${question.status}.`
            }
          ],
          structuredContent: question
        }))
      )
    }
  )

  if (input.sandbox === 'vm')
    server.registerTool(
      'request_network_host',
      {
        description:
          'Ask a person to let you reach a host that Kitman refused you. It answers at once and never waits for the person: go on with other work, and a note tells you their answer. Ask once for each host, and only for one the work needs. A host on a private network can be opened only in the kitman.config.ts of the repository, not here.',
        inputSchema: adapt(RequestNetworkHostArguments),
        outputSchema: adapt(AnyResult),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
      },
      args => {
        const host = RuntimeType.isString(args.host) ? args.host : ''

        return run(
          Effect.map(
            request<NetworkHostRequested>('/network-hosts', {
              host,
              reason: RuntimeType.isString(args.reason) ? args.reason : ''
            }),
            answer => {
              const told = { ...answer, next: requestedHostText(host, answer) }

              return { ...text(encodeJsonStringSync(told)), structuredContent: told }
            }
          )
        )
      }
    )

  const loaded = new Set<string>()
  const skillsDir = input.skillsDir

  /** The loadable skills of the Run's Kits, by name, each with its SKILL.md and the directory it is in. */
  const kitSkills = Effect.gen(function* () {
    if (skillsDir === undefined) return []
    const fs = yield* FileSystem.FileSystem

    const fitting = input.fittingSkills ?? []
    const rank = (name: string) => (fitting.includes(name) ? fitting.indexOf(name) : fitting.length)

    const names = (yield* fs.readDirectory(skillsDir).pipe(Effect.orElseSucceed(() => []))).toSorted(
      (a, b) => rank(a) - rank(b) || a.localeCompare(b)
    )

    return yield* Effect.forEach(names, name =>
      fs.readFileString(`${skillsDir}/${name}/SKILL.md`).pipe(
        Effect.map(skill => [
          {
            name,
            description: skillDescription(skill),
            body: `${skill.trim()}\n\nThe skill's directory, for the files it points to: ${skillsDir}/${name}`
          }
        ]),
        Effect.orElseSucceed(() => [])
      )
    ).pipe(Effect.map(found => found.flat()))
  })

  /** A Kit's own `scope-tasks` replaces Kitman's. */
  const loadable = Effect.map(kitSkills, skills =>
    skills.some(({ name }) => name === scopeTasksSkill.name)
      ? skills
      : [
          ...skills,
          { name: scopeTasksSkill.name, description: scopeTasksSkill.summary, body: scopeTasksSkill.body.trim() }
        ]
  )

  server.registerTool(
    'skills',
    {
      description:
        "List the Run's skills you can load with no name, or load one by name; a second load answers that it is already in your context unless you pass reload: true after compaction.",
      // No output schema: Claude Code shows a tool's structured content in place of its text, and the body is text.
      inputSchema: adapt(SkillsArguments),
      annotations: { readOnlyHint: true, idempotentHint: false }
    },
    args =>
      runMcpEffect(
        Effect.map(loadable, skills => {
          const name = RuntimeType.isString(args.name) ? args.name : undefined

          if (name === undefined) return text(skills.map(found => `- ${found.name}: ${found.description}`).join('\n'))

          const found = skills.find(candidate => candidate.name === name)

          if (found === undefined)
            return failure(`No loadable skill is named ${name}; call skills with no name to list them.`)

          if (loaded.has(name) && args.reload !== true)
            return text(`${name} is already in your context; call again with reload: true if compaction removed it.`)
          loaded.add(name)

          return text(found.body)
        })
      )
  )

  server.registerTool(
    'search_run_files',
    {
      description:
        'Search Run Files across Runs in this Workspace by text or regex, filtered by Task, Run, Loop, check name, status and time. Returns file, line number, matched line and link.',
      inputSchema: adapt(SearchRunFilesArguments),
      outputSchema: adapt(AnyResult),
      annotations: { readOnlyHint: true, idempotentHint: true }
    },
    args =>
      run(
        Effect.gen(function* () {
          const q = RuntimeType.isString(args.q) ? args.q : ''

          if (q.length === 0) return failure('Provide a non-empty search query `q`.')

          const params = new URLSearchParams({ q })

          for (const key of ['mode', 'task', 'runId', 'loop', 'check', 'status', 'since', 'until', 'name', 'cursor']) {
            const value = args[key]

            if (RuntimeType.isString(value) && value.length > 0) params.set(key, value)
          }

          if (args.caseSensitive === true) params.set('caseSensitive', 'true')

          if (RuntimeType.isNumber(args.limit) && Number.isInteger(args.limit) && args.limit >= 1)
            params.set('limit', String(args.limit))

          const result = yield* request<RunFileSearchResult>(`/run-files/search?${params.toString()}`)

          const summary = [
            ...(result.matches.length === 0
              ? [`No matches across ${result.filesScanned} file${result.filesScanned === 1 ? '' : 's'}.`]
              : result.matches.map(
                  hit =>
                    `${[`${hit.file.name}:${hit.lineNumber}`, ...runFileTryWords(hit.file)].join(', ')} (${hit.link}): ${hit.line}`
                )),
            ...(result.stoppedBy === undefined
              ? []
              : ['This search stopped after reading as much as one request may; more files remain.']),
            ...(result.hasMore && result.nextCursor !== undefined
              ? [`More matches remain (nextCursor: ${result.nextCursor}).`]
              : [])
          ].join('\n')

          return {
            content: [{ type: 'text', text: summary }],
            structuredContent: result
          }
        })
      )
  )

  server.registerTool(
    'test_failures',
    {
      description:
        'Query failed tests across Runs from JUnit reports and check output: which tests failed, how often and since when.',
      inputSchema: adapt(TestFailuresArguments),
      outputSchema: adapt(AnyResult),
      annotations: { readOnlyHint: true, idempotentHint: true }
    },
    args =>
      run(
        Effect.gen(function* () {
          const params = new URLSearchParams()

          for (const key of ['task', 'runId', 'loop', 'check', 'test', 'since', 'until']) {
            const value = args[key]

            if (RuntimeType.isString(value) && value.length > 0) params.set(key, value)
          }

          if (RuntimeType.isNumber(args.limit) && Number.isInteger(args.limit) && args.limit >= 1)
            params.set('limit', String(args.limit))

          const suffix = params.size === 0 ? '' : `?${params.toString()}`
          const result = yield* request<CheckTestFailuresResult>(`/test-failures${suffix}`)

          const summary =
            result.failures.length === 0
              ? 'No test failures matched.'
              : result.failures
                  .map(
                    item =>
                      `${item.checkName} | ${item.testName}: ${item.failureCount} failure${item.failureCount === 1 ? '' : 's'} across ${item.runCount} Run${item.runCount === 1 ? '' : 's'} since ${item.firstFailedAt} (${item.latestLink})`
                  )
                  .join('\n')

          return {
            content: [{ type: 'text', text: summary }],
            structuredContent: result
          }
        })
      )
  )

  server.registerTool(
    'vision_record',
    {
      description:
        "Read what a Vision's PM ranks Missions by, newest first, a page at a time: its Runs and Builds with their failures and spend, open Bug Tasks, Firewatch Runs, Releases, Tasks in no Mission and your Delivery Owner's Inbox. A list cuts long texts and counts the failed Steps it leaves out as moreFailedSteps; an id gives one item whole. Only the agent of a Vision's PM may; it shows what its Delivery Owner may see and changes nothing.",
      inputSchema: adapt(VisionRecordArguments),
      outputSchema: adapt(AnyResult),
      annotations: { readOnlyHint: true, idempotentHint: true }
    },
    args =>
      run(
        Effect.gen(function* () {
          const params = new URLSearchParams()

          for (const key of ['read', 'id', 'since', 'outcome', 'loop', 'cursor']) {
            const value = args[key]

            if (RuntimeType.isString(value) && value.length > 0) params.set(key, value)
          }

          if (RuntimeType.isNumber(args.limit)) params.set('limit', String(args.limit))

          const page = yield* request<VisionRecordPage>(`/vision-record?${params.toString()}`)

          return { content: [{ type: 'text', text: encodeJsonStringSync(page) }], structuredContent: page }
        })
      )
  )

  if (input.fileRoots === undefined) return

  const unreadable = (path: string) => () => new StepToolRequestError({ message: `Could not read ${path}.` })

  /** The file's real path, unless it or a link on the way leads outside the roots. */
  const attachable = (path: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Path.Path
      const roots = [...(input.fileRoots ?? []), ...(input.logDir === undefined ? [] : [input.logDir])]
      const real = yield* fs.realPath(paths.resolve(roots[0] ?? '', path)).pipe(Effect.mapError(unreadable(path)))
      const realRoots = yield* Effect.forEach(roots, root => Effect.option(fs.realPath(root)))

      if (!realRoots.some(root => Option.isSome(root) && isPathWithin(paths, root.value, real)))
        return yield* new StepToolRequestError({
          message: `${path} is outside your workspace and temp directory; attach only files from there.`
        })

      return real
    })

  const readRange = (path: string, offset: number, size: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        const file = yield* (yield* FileSystem.FileSystem).open(path)

        return Option.getOrElse(yield* file.readAlloc(size, { position: BigInt(offset) }), () => new Uint8Array())
      })
    ).pipe(Effect.mapError(unreadable(path)))

  /** A new directory in the Step's temp directory, which the agent reads with its own tools. */
  const makeStepDirectory = (prefix: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = input.logDir ?? input.fileRoots?.[1]

      if (input.logDir !== undefined) yield* fs.makeDirectory(input.logDir, { recursive: true })

      return yield* fs.makeTempDirectory({ prefix, ...(root === undefined ? undefined : { directory: root }) })
    })

  const download = (url: string) =>
    Effect.gen(function* () {
      const response = yield* Effect.tryPromise({
        try: () => (input.fetch ?? fetch)(new URL(url), { method: 'GET' }),
        catch: () => new StepToolRequestError({ message: 'Storage could not be reached.' })
      })

      if (!response.ok)
        return yield* new StepToolRequestError({ message: `Storage refused the download (${response.status}).` })

      const body = response.body

      return body === null
        ? Stream.empty
        : Stream.fromReadableStream({
            evaluate: () => body,
            onError: () => new StepToolRequestError({ message: 'The download broke off.' })
          })
    }).pipe(Stream.unwrap)

  const saveLog = (url: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const file = `${yield* makeStepDirectory('kitman-check-')}/output.log`
      const downloaded = `${file}.download`

      yield* download(url).pipe(Stream.run(fs.sink(downloaded)))

      // Kitman stores a check's log as zstd; the agent searches it as text.
      if (sniffCompression(yield* readRange(downloaded, 0, 4)) === 'zstd') {
        yield* fs.stream(downloaded).pipe(makeCompression().zstd.decompressStream, Stream.run(fs.sink(file)))
        yield* fs.remove(downloaded)
      } else yield* fs.rename(downloaded, file)

      return file
    }).pipe(Effect.mapError(error => new StepToolRequestError({ message: error.message })))

  const logEnd = (file: string) =>
    Effect.gen(function* () {
      const size = Number(
        (yield* (yield* FileSystem.FileSystem).stat(file).pipe(Effect.mapError(unreadable(file)))).size
      )

      const from = Math.max(0, size - shownLogBytes)
      const end = new TextDecoder().decode(yield* readRange(file, from, shownLogBytes))

      return from === 0
        ? `The full output is at ${file}:\n${end}`
        : `The full output, ${size} bytes, is at ${file}. It ends with:\n${end}`
    })

  const checkOutput = (evidenceId: string) =>
    Effect.gen(function* () {
      const { check, outputTail, log, logMissing } = yield* request<StepCheckOutput>(
        `/checks/${encodeURIComponent(evidenceId)}/output`
      )

      const kept =
        log === undefined
          ? Effect.fail(new StepToolRequestError({ message: logMissing ?? 'The Run no longer keeps its log.' }))
          : Effect.flatMap(saveLog(log.url), logEnd)

      const output = yield* kept.pipe(
        Effect.catch(error =>
          Effect.succeed(
            outputTail === ''
              ? `${error.message} Kitman holds none of its output.`
              : `${error.message} So only the end of its output is left:\n${outputTail}`
          )
        )
      )

      return text(`${checkLines(check)}\n${output}`)
    })

  server.registerTool(
    'check_output',
    {
      description:
        "Read the full output of a check Kitman ran that failed for this Run or the Run it continues. With no check it lists the failed checks and their failing tests; with one it saves the whole output to a file and shows the output's end.",
      // No output schema: Claude Code shows a tool's structured content in place of its text, and the output is text.
      inputSchema: adapt(CheckOutputArguments),
      annotations: { readOnlyHint: true, idempotentHint: true }
    },
    args =>
      run(
        Effect.gen(function* () {
          const { checks } = yield* request<StepFailedChecks>('/checks')
          const asked = RuntimeType.isString(args.check) ? args.check : undefined

          if (asked === undefined)
            return text(checks.length === 0 ? 'No check has failed for this Run.' : checkList(checks))

          const found = checks.find(check => check.evidenceId === asked) ?? checks.find(check => check.name === asked)

          return found === undefined
            ? failure(
                `No failed check is named ${asked}. ${checks.length === 0 ? 'No check has failed for this Run.' : `Failed checks: ${[...new Set(checks.map(check => check.name))].join(', ')}.`}`
              )
            : yield* checkOutput(found.evidenceId)
        })
      )
  )

  const saveRunFile = ({ file, url }: StepRunFile) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* makeStepDirectory('kitman-file-')
      const path = `${directory}/${savedFileName(file)}`
      const hash = sha256Hasher()
      const stored = download(url).pipe(Stream.tap(chunk => Effect.sync(() => hash.update(chunk))))

      yield* (file.encoding === 'zstd' ? makeCompression().zstd.decompressStream(stored) : stored).pipe(
        Stream.run(fs.sink(path)),
        Effect.filterOrFail(
          () => hash.digest('hex') === file.sha256,
          () =>
            new StepToolRequestError({
              message: `The download of ${file.name} does not match the file Kitman holds; try again.`
            })
        ),
        Effect.onError(() => Effect.ignore(fs.remove(directory, { recursive: true })))
      )

      return path
    }).pipe(Effect.mapError(error => new StepToolRequestError({ message: error.message })))

  server.registerTool(
    'run_file',
    {
      description:
        "Save a Run File by its id to your temp directory, to open an HTML page, image or other file that your Run, or another Run under the same root Run, keeps. Answers with the file's path, media type, size and caption, not its contents.",
      inputSchema: adapt(RunFileArguments),
      outputSchema: adapt(AnyResult),
      annotations: { readOnlyHint: true, idempotentHint: true }
    },
    args =>
      run(
        Effect.gen(function* () {
          const id = RuntimeType.isString(args.id) ? args.id : ''

          if (id === '') return failure('Provide the `id` of a Run File.')
          const response = yield* send(`/files/${encodeURIComponent(id)}`)

          if (!response.ok) {
            const { message } = yield* refusalIn(response)

            return failure(message === '' ? `Kitman refused the request (${response.status}).` : message)
          }

          const kept = yield* bodyOf<StepRunFile>(response)

          const saved = {
            path: yield* saveRunFile(kept),
            contentType: kept.file.contentType,
            size: runFileContentBytes(kept.file),
            ...(kept.file.caption === undefined ? undefined : { caption: kept.file.caption })
          }

          return { content: [{ type: 'text', text: encodeJsonStringSync(saved) }], structuredContent: saved }
        })
      )
  )

  const put = (target: { readonly url: string; readonly headers?: Record<string, string> }, body: Uint8Array) =>
    Effect.gen(function* () {
      const response = yield* Effect.tryPromise({
        try: () =>
          (input.fetch ?? fetch)(new URL(target.url), {
            method: 'PUT',
            headers: target.headers ?? {},
            body: body.slice()
          }),
        catch: () => new StepToolRequestError({ message: 'Storage could not be reached.' })
      })

      if (!response.ok)
        return yield* new StepToolRequestError({ message: `Storage refused the upload (${response.status}).` })

      return response.headers.get('etag') ?? ''
    })

  /** Takes the slot; a file Kitman won't keep fails with its reason and the numbers. */
  const slot = (name: string, file: JsonObject) =>
    Effect.gen(function* () {
      const response = yield* send('/files', file)

      if (response.status !== 422) return yield* bodyOf<{ file: RunFileRecord; upload?: RunFileUpload }>(response)
      const { code, message } = yield* refusalIn(response)

      return yield* new StepToolRequestError({
        message: `Kitman did not keep ${name} (${code.replace(/^run_file_/, '')}): ${message}`
      })
    })

  const upload = (path: string, file: RunFileRecord, target: RunFileUpload, fallbackSize: number) =>
    target.kind === 'single'
      ? Effect.as(
          Effect.flatMap(readRange(path, 0, file.byteSize ?? fallbackSize), body => put(target, body)),
          undefined
        )
      : Effect.forEach(target.parts, part =>
          Effect.gen(function* () {
            const fresh =
              Date.parse(part.expiresAt) - (yield* Clock.currentTimeMillis) > partUrlMarginMillis
                ? part
                : ((yield* request<{ parts: readonly (typeof RunFilePartUrl.Type)[] }>(
                    `/files/${encodeURIComponent(file.id)}/parts`,
                    { partNumbers: [part.partNumber] }
                  )).parts[0] ?? part)

            const body = yield* readRange(path, (part.partNumber - 1) * target.partSize, target.partSize)

            return { partNumber: part.partNumber, etag: yield* put(fresh, body) }
          })
        )

  /** `file`, or a copy of it without the login where it holds one. */
  const withoutLogin = (file: string, path: string) =>
    Effect.gen(function* () {
      const redaction = yield* login

      if (redaction.longest === 0) return file
      const fs = yield* FileSystem.FileSystem
      const bytes = loginBytesRedaction(redaction)
      const copy = yield* fs.makeTempFileScoped({ prefix: 'kitman-attach-' })

      yield* fs
        .stream(file)
        .pipe(
          Stream.map(bytes.next),
          Stream.concat(Stream.suspend(() => Stream.make(bytes.end()))),
          Stream.run(fs.sink(copy))
        )

      if (!bytes.found()) return file
      yield* tellOfLogin

      return copy
    }).pipe(Effect.mapError(error => (error instanceof StepToolRequestError ? error : unreadable(path)())))

  server.registerTool(
    'attach_file',
    {
      description:
        'Keep a file from your workspace or temp directory on the Run, such as a screenshot of the UI you changed, for a person to look at. Return data in your Output, not as a file. Cite the file in your Output as {"runFile": id}, or in an ask block by the same id.',
      inputSchema: adapt(AttachFileArguments),
      outputSchema: adapt(AnyResult),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
    },
    args =>
      run(
        Effect.gen(function* () {
          const path = RuntimeType.isString(args.path) ? args.path : ''
          const real = yield* attachable(path)
          const fs = yield* FileSystem.FileSystem
          const name = (yield* Path.Path).basename(real)
          const contentType = runFileContentType(name)
          const source = yield* withoutLogin(real, path)
          const rawSize = Number((yield* fs.stat(source).pipe(Effect.mapError(unreadable(path)))).size)

          let uploadPath = source
          let byteSize = rawSize
          let encoding: { readonly encoding: 'zstd'; readonly contentBytes: number } | undefined

          if (rawSize > 0 && isStoredCompressed(contentType)) {
            const compressed = yield* fs
              .makeTempFileScoped({ prefix: 'kitman-attach-' })
              .pipe(Effect.mapError(unreadable(path)))

            let contentBytes = 0

            yield* fs.stream(source).pipe(
              Stream.tap(chunk => Effect.sync(() => (contentBytes += chunk.byteLength))),
              makeCompression().zstd.compressFramed(),
              Stream.run(fs.sink(compressed)),
              Effect.mapError(unreadable(path))
            )

            uploadPath = compressed
            byteSize = Number((yield* fs.stat(compressed).pipe(Effect.mapError(unreadable(path)))).size)
            encoding = { encoding: 'zstd', contentBytes }
          }

          const hash = sha256Hasher()

          yield* Stream.runForEach(fs.stream(uploadPath), chunk => Effect.sync(() => hash.update(chunk))).pipe(
            Effect.mapError(unreadable(path))
          )

          const slotted = yield* slot(name, {
            name,
            ...(RuntimeType.isString(args.caption) ? { caption: args.caption } : undefined),
            contentType,
            byteSize,
            sha256: hash.digest('hex'),
            ...encoding
          })

          const parts =
            slotted.upload === undefined ? undefined : yield* upload(uploadPath, slotted.file, slotted.upload, byteSize)

          const kept =
            slotted.upload === undefined
              ? slotted.file
              : yield* request<RunFileRecord>(
                  `/files/${encodeURIComponent(slotted.file.id)}/complete`,
                  parts === undefined ? {} : { parts }
                )

          if (kept.status !== 'available')
            return failure(`Kitman did not keep ${name}: the stored bytes do not match its size, digest or type.`)

          return {
            content: [
              {
                type: 'text' as const,
                text: `Kept ${name} on the Run as ${kept.kind} file ${kept.id}. Cite it in your Output as {"runFile": "${kept.id}"}.`
              }
            ],
            structuredContent: { runFile: kept.id, kind: kept.kind }
          }
        }).pipe(Effect.scoped)
      )
  )
}

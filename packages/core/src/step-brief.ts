import { Compile } from 'typebox/schema'
import { hmacSha256, timingSafeEqualText } from './crypto'
import { encodeJsonStringSync } from './json'
import { scanDurableSurface, type RedactionFinding } from './redaction'
import { runFileReferences, type CitedRunFile } from './run-file'
import type { JsonObject } from './runtime-type'

const uncitable = (run: { readonly runId: string; readonly files: readonly CitedRunFile[] }, id: string) => {
  const file = run.files.find(candidate => candidate.id === id)

  if (file === undefined || file.runId !== run.runId || file.purpose !== 'evidence')
    return `${id} is not a file of this Run`

  return file.status === 'available' ? undefined : `Run File ${id} was ${file.status}; cite an available file`
}

/**
 * Validates an Output against its JSON Schema and checks each RunFile field against the Run's files; the message is
 * what the agent sees for its one repair.
 */
export function validateAgentOutput(
  schema: JsonObject,
  output: JsonObject,
  run: { readonly runId: string; readonly files: readonly CitedRunFile[] } = { runId: '', files: [] }
): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  const [valid, errors] = Compile(schema).Errors(output)

  if (!valid)
    return {
      ok: false,
      message: errors
        .slice(0, 5)
        .map(error => `${error.instancePath || '/'}: ${error.message}`)
        .join('; ')
    }

  const refused = runFileReferences(schema, output).flatMap(({ field, id }) => {
    const reason = uncitable(run, id)

    return reason === undefined ? [] : [`${field}: ${reason}`]
  })

  if (refused.length > 0) return { ok: false, message: refused.slice(0, 5).join('; ') }

  // An Output is prose an agent writes, such as a plan, so it runs past the 1 KiB a durable field otherwise keeps.
  const scan = scanDurableSurface(output, 'output', { maxTextLength: maxOutputTextLength })

  return scan.clean
    ? { ok: true }
    : {
        ok: false,
        message: `Output refused: ${scan.findings
          .slice(0, 5)
          .map(finding => `${finding.path} ${refusalReason(finding)}`)
          .join('; ')}. Correct those fields and submit again.`
      }
}

export const maxOutputTextLength = 64 * 1024

// Names the rule only; the finding's value never goes back to the agent.
const refusalReason = (finding: RedactionFinding) =>
  finding.rule === 'unbounded-text'
    ? `is longer than ${maxOutputTextLength} characters`
    : finding.rule === 'unsupported-value'
      ? 'holds a value that is not text, a number, a boolean or null'
      : `looks like ${classificationNames[finding.classification]}${spanOf(finding)}${ruleHint(finding.rule)}`

// One-based and inclusive, as a person counts characters.
const spanOf = (finding: RedactionFinding) =>
  finding.span === undefined ? '' : ` at characters ${finding.span.start + 1}–${finding.span.end}`

const ruleHints = new Map([
  ['private-key', 'a private key block'],
  ['bearer-token', 'a bearer token'],
  ['provider-token', 'a provider token such as ghp_ or glpat-'],
  ['credential-assignment', 'a value after a word such as token, secret or password'],
  ['credential-url', 'a link with a user, a password or a query']
])

const credentialRules = new Set(['private-key', 'bearer-token', 'provider-token', 'credential-assignment'])

const ruleHint = (rule: string) => {
  const hint = ruleHints.get(rule)

  if (hint === undefined) return ''

  return credentialRules.has(rule)
    ? ` (${rule}: ${hint}). Write a placeholder such as <token> or a secret reference instead, or reword it`
    : ` (${rule}: ${hint})`
}

const classificationNames: Record<RedactionFinding['classification'], string> = {
  secret: 'a secret',
  credential: 'a credential',
  pii: 'personal data',
  source: 'pasted source code',
  log: 'a pasted log',
  diff: 'a pasted diff',
  transcript: 'a pasted transcript',
  provider_payload: 'a raw provider payload',
  url: 'a URL with credentials or a query',
  path: 'a local file path',
  unknown: 'unsafe content'
}

/** The Step brief: the Harness's system prompt where it takes one there, otherwise the first message. */
export function renderStepBriefPrompt(input: {
  readonly instruction: string
  readonly contextPackMarkdown?: string
  readonly outputSchema: JsonObject
}): string {
  return [
    input.instruction,
    input.contextPackMarkdown === undefined ? undefined : `# Context Pack\n\n${input.contextPackMarkdown}`,
    `# Output\n\nWhen you are done, call the Kitman MCP tool submit_output exactly once with your Output, as submit_output({ output: <your Output> }). It must match this JSON Schema:\n\n${encodeJsonStringSync(input.outputSchema)}\n\nKeep each text field within the maxLength the schema gives. Kitman refuses secrets and credentials, URLs with a query or credentials, absolute local file paths (use repository-relative paths), and pasted logs, diffs, transcripts or source.\n\nIf it is refused, read the message, correct the Output and submit once more; a second invalid Output fails the Step. You can read this brief again with the Kitman MCP tool step_brief.`
  ]
    .filter(part => part !== undefined)
    .join('\n\n')
}

type ContextArtifact = { readonly title: string; readonly kind: string; readonly text: string }

/** An answered Question of the Run, as a later Step's brief carries it. */
export type EarlierAnswer = {
  readonly prompt: string
  readonly options?: readonly string[]
  readonly answer: string
  /** The person answered in words instead of picking an option, so it declines none by itself. */
  readonly inWords?: true
  /** Nobody answered: the Run took the Question's default, or full auto took its answer. */
  readonly byDefault?: true
}

/** How much of one answered Question's prompt a brief carries, as much as an agent's ask allows; every answer is kept whole. */
export const BriefAnswerPromptCap = 4_000

/** How much of a longer prompt's start a brief keeps; the rest of the cap goes to its end, where the decision is. */
const BriefAnswerPromptHead = 1_000

const answerLine = (item: EarlierAnswer) => {
  const options = item.options ?? []
  const offered = item.inWords === true ? options : []
  const declined = item.inWords === true ? [] : options.filter(option => option !== item.answer)

  const prompt =
    item.prompt.length <= BriefAnswerPromptCap
      ? item.prompt
      : `${item.prompt.slice(0, BriefAnswerPromptHead)} […] ${item.prompt.slice(-(BriefAnswerPromptCap - BriefAnswerPromptHead))}`

  return [
    `- ${prompt}`,
    ...(offered.length === 0 ? [] : [`  Offered: ${offered.join('; ')}`]),
    `  ${item.inWords === true ? 'Answer, in words' : 'Answer'}: ${item.answer}${item.byDefault === true ? ' (taken by default)' : ''}`,
    ...(declined.length === 0 ? [] : [`  Declined: ${declined.join('; ')}`])
  ].join('\n')
}

/** How much of one artifact's text a brief carries, about 1.5k tokens; the rest stays on the Run. */
export const BriefArtifactCap = 6_000

/** How many artifacts from earlier Runs a brief carries. */
const EarlierArtifactLimit = 3

/** The first artifact of each kind, in order. */
const firstOfEachKind = <A extends ContextArtifact>(items: readonly A[]) =>
  items.filter((item, index) => items.findIndex(other => other.kind === item.kind) === index)

const capped = (text: string) =>
  text.length <= BriefArtifactCap
    ? text
    : `${text.slice(0, BriefArtifactCap)}\n\n[cut: ${text.length - BriefArtifactCap} more characters; the full artifact is on the Run]`

/**
 * A program agent Step's ContextPack: its Task's context, the newest artifact of each kind in this Run and in the
 * Task's earlier Runs, each capped, and what earlier attempts of the Step recorded; then the answers to the Run's
 * Questions, its Intent and steering. Undefined when there is nothing to say.
 */
export function programStepContext(input: {
  readonly taskContext?: string
  readonly standingOrders?: string
  /** Oldest first. */
  readonly runArtifacts: readonly ContextArtifact[]
  /** Newest first. */
  readonly earlierArtifacts: readonly ContextArtifact[]
  readonly handoff: readonly { readonly attempt: number; readonly kind: string; readonly content: string }[]
  /** The answered Questions of the Run's lineage, oldest first. */
  readonly answers?: readonly EarlierAnswer[]
  /** The Run's current Intent, as Oversight renders it. */
  readonly intent?: string
  readonly steering?: readonly string[]
}): string | undefined {
  const artifacts = (heading: string, items: readonly ContextArtifact[]) =>
    items.length === 0
      ? undefined
      : `## ${heading}\n\n${items.map(item => `### ${item.title} (${item.kind})\n\n${capped(item.text)}`).join('\n\n')}`

  const sections = [
    input.taskContext === undefined ? undefined : `## Task\n\n${input.taskContext}`,
    input.standingOrders,
    artifacts('This Run', firstOfEachKind([...input.runArtifacts].reverse()).reverse()),
    artifacts('From earlier Runs', firstOfEachKind(input.earlierArtifacts).slice(0, EarlierArtifactLimit)),
    input.handoff.length === 0
      ? undefined
      : `## Handoff from earlier attempts\n\nThis Step was started before on another Runner and did not finish. Continue from what it recorded:\n\n${input.handoff.map(update => `- Attempt ${update.attempt}, ${update.kind}: ${update.content}`).join('\n')}`,
    (input.answers ?? []).length === 0
      ? undefined
      : `## Answers so far\n\nA person already answered these Questions in this Run. Do not ask them again, and never recommend an option an answer declined. What an answer puts out of scope is settled: report it as the answer says, and do not count it as unmet or as a blocker.\n\n${(input.answers ?? []).map(answerLine).join('\n')}`,
    input.intent === undefined ? undefined : `## Intent\n\nThe Run is held to this. Stay inside it:\n\n${input.intent}`,
    (input.steering ?? []).length === 0
      ? undefined
      : `## Steering\n\nA person following this Run, or Kitman’s oversight, sent these notes since the last agent Step. Follow them:\n\n${(input.steering ?? []).map(note => `- ${note}`).join('\n')}`
  ].filter(section => section !== undefined)

  return sections.length === 0 ? undefined : sections.join('\n\n')
}

const withoutFrontmatter = (skill: string) => skill.replace(/^---\n[\s\S]*?\n---\n/u, '').trim()

/**
 * The skill the Step runs, then the program's prompt, then the Kitman tools every Step has: asking, files and skills.
 */
export const programStepInstruction = (
  prompt: string,
  options: {
    readonly missingSkills?: readonly string[]
    /** The skill the Step runs, with its SKILL.md, which is undefined when no Kit of the Run provides it. */
    readonly runSkill?: { readonly name: string; readonly skill: string | undefined }
  } = {}
) =>
  [
    options.runSkill?.skill === undefined
      ? undefined
      : `# Run skill: ${options.runSkill.name}\n\nThis Step runs the skill ${options.runSkill.name}, as a person runs /${options.runSkill.name}. The Run's rules and the prompt after it adapt it.\n\n${withoutFrontmatter(options.runSkill.skill)}`,
    prompt,
    'Kitman tools: ask a person only with ask. To show a person a file, such as a screenshot, keep it on the Run with attach_file and cite it in your Output; data goes in your Output. Read the full output of a check that failed for this Run, or the Run it continues, with check_output. Your listed skills come first; list the others with skills and load one with skills({ name }). A loaded skill stays in your context, so load it again only with reload: true after compaction.',
    (options.missingSkills ?? []).length === 0
      ? undefined
      : `Named skills not installed: ${(options.missingSkills ?? []).join(', ')}. Follow the prompt's fallback.`,
    options.runSkill === undefined || options.runSkill.skill !== undefined
      ? undefined
      : `The skill this Step runs, ${options.runSkill.name}, is not installed. Follow the prompt alone.`
  ]
    .filter(part => part !== undefined)
    .join('\n\n')

type StepCredentialLease = {
  readonly stepAttemptId: string
  readonly leaseId: string
  readonly fencingToken: string
}

const StepCredentialPrefix = 'ksa1'

/** The agent's credential for StepAttempt-scoped Kitman MCP tools; it is valid only for the lease it was minted for. */
export function mintStepCredential(secret: string, lease: StepCredentialLease): string {
  const mac = hmacSha256(secret, [lease.stepAttemptId, '\n', lease.leaseId, '\n', lease.fencingToken], 'base64url')

  return `${StepCredentialPrefix}.${Buffer.from(lease.stepAttemptId).toString('base64url')}.${mac}`
}

export function stepCredentialAttemptId(credential: string): string | undefined {
  const [prefix, attemptId, mac] = credential.split('.')

  if (prefix !== StepCredentialPrefix || attemptId === undefined || mac === undefined) return undefined

  return Buffer.from(attemptId, 'base64url').toString('utf8') || undefined
}

export function stepCredentialMatches(secret: string, credential: string, lease: StepCredentialLease): boolean {
  return timingSafeEqualText(credential, mintStepCredential(secret, lease))
}

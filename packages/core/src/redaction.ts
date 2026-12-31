import * as Schema from 'effect/Schema'
import { isDateTime } from './schema'
import * as Data from 'effect/Data'
import type { JsonValue } from './runtime-type'
import * as RuntimeType from './runtime-type'
import { isSecretReference } from './secret'

const DurableSurfaceContractVersion = 'durable-redaction.v1' as const

const EvidenceRefContractVersion = 'evidence-ref.v1' as const

export const RedactionClassifications = [
  'secret',
  'credential',
  'pii',
  'source',
  'log',
  'diff',
  'transcript',
  'provider_payload',
  'url',
  'path',
  'unknown'
] as const

type RedactionClassification = (typeof RedactionClassifications)[number]

const RedactionClassificationSchema = Schema.Union([
  Schema.Literal('secret'),
  Schema.Literal('credential'),
  Schema.Literal('pii'),
  Schema.Literal('source'),
  Schema.Literal('log'),
  Schema.Literal('diff'),
  Schema.Literal('transcript'),
  Schema.Literal('provider_payload'),
  Schema.Literal('url'),
  Schema.Literal('path'),
  Schema.Literal('unknown')
])

const RedactionFindingSchema = Schema.Struct({
  path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  classification: RedactionClassificationSchema,
  rule: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  preview: Schema.String.check(Schema.isMaxLength(160)),
  sha256: Schema.String.check(Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u'))),
  /** Where in the text the rule matched, so the writer can fix it without the value echoed back. */
  span: Schema.optionalKey(
    Schema.Struct({ start: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), end: Schema.Int })
  )
})

export type RedactionFinding = (typeof RedactionFindingSchema)['Type']

export const EvidenceRef = Schema.Struct({
  contractVersion: Schema.Literal(EvidenceRefContractVersion),
  kind: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  summary: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  sha256: Schema.String.check(Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u'))),
  redaction: Schema.Literal('redacted'),
  findingCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  classifications: Schema.Array(RedactionClassificationSchema).check(Schema.isMaxLength(20))
})

export type EvidenceRef = (typeof EvidenceRef)['Type']

const RedactionSurfaceKinds = ['api', 'mcp', 'cli', 'web', 'event', 'log', 'evidence', 'export'] as const

export const RedactionSurfaceKindSchema = Schema.Literals(RedactionSurfaceKinds)

export type RedactionSurfaceKind = (typeof RedactionSurfaceKinds)[number]

export const RedactionWaiver = Schema.Struct({
  contractVersion: Schema.Literal('redaction-waiver.v1'),
  id: Schema.String.check(Schema.isMinLength(1)),
  workspaceId: Schema.String.check(Schema.isMinLength(1)),
  findingId: Schema.String.check(Schema.isMinLength(1)),
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
  authorityActorType: Schema.Union([
    Schema.Literal('human'),
    Schema.Literal('delegated_agent'),
    Schema.Literal('agent')
  ]),
  authorityActorId: Schema.String.check(Schema.isMinLength(1)),
  authorityRole: Schema.Union([Schema.Literal('owner'), Schema.Literal('admin')]),
  expiresAt: Schema.optionalKey(Schema.String.check(isDateTime)),
  createdAt: Schema.String.check(isDateTime)
})

export type RedactionWaiver = (typeof RedactionWaiver)['Type']

export function assertRedactionWaiverAuthority(role: string | undefined): asserts role is 'owner' | 'admin' {
  const normalized = role?.toLowerCase()

  if (normalized !== 'owner' && normalized !== 'admin')
    throw new Error('redaction waiver requires workspace owner or admin authority')
}

export type DurableSurfaceScan = {
  readonly contractVersion: typeof DurableSurfaceContractVersion
  readonly clean: boolean
  readonly findings: readonly RedactionFinding[]
  readonly unknownFindings: readonly RedactionFinding[]
}

type RedactedDurableSurface = {
  readonly value: JsonValue
  readonly findings: readonly RedactionFinding[]
  readonly scan: DurableSurfaceScan
}

export class DurableSurfaceScanError extends Data.TaggedError('DurableSurfaceScanError')<{
  readonly message: string
  readonly findings: readonly RedactionFinding[]
}> {
  constructor(findings: readonly RedactionFinding[]) {
    super({ message: 'Durable surface scanner rejected unsafe or unknown content', findings })
  }
}

const MAX_FINDINGS = 200

const MAX_DEPTH = 32

const REDACTED_PATTERN = /^\[REDACTED(?::[a-z_]+)?\]$/u

const LIVE_CANONICAL_ID_KEYS = new Set([
  'workspace_id',
  'team_id',
  'task_id',
  'session_id',
  'step_attempt_id',
  'agent_identity_id',
  'memory_id',
  'context_pack_id',
  'loop_id',
  'run_id',
  'loop_change_id',
  'approval_id',
  'subject_id',
  'item_id',
  'runner_id',
  'runner_replica_id',
  'work_unit_id',
  'placement_id',
  'dependency_id',
  'detail_id',
  'run_event_id',
  'run_message_id',
  'run_result_id',
  'sender_run_id',
  'recipient_run_id',
  'lease_id',
  'client_mutation_id'
])

const CANONICAL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,239}$/u

interface RedactionClassificationIndex {
  readonly [normalizedKey: string]: RedactionClassification
}

const KEY_CLASSIFICATION: RedactionClassificationIndex = {
  secret: 'secret',
  secret_value: 'secret',
  client_secret: 'secret',
  private_key: 'secret',
  password: 'secret',
  token: 'credential',
  fencing_token: 'credential',
  access_token: 'credential',
  refresh_token: 'credential',
  authorization: 'credential',
  cookie: 'credential',
  credential: 'credential',
  credential_value: 'credential',
  api_key: 'credential',
  email: 'pii',
  phone: 'pii',
  telephone: 'pii',
  address: 'pii',
  postal_address: 'pii',
  ssn: 'pii',
  social_security_number: 'pii',
  date_of_birth: 'pii',
  full_name: 'pii',
  first_name: 'pii',
  last_name: 'pii',
  source_code: 'source',
  raw_source: 'source',
  source_snapshot: 'source',
  file_content: 'source',
  raw_log: 'log',
  raw_logs: 'log',
  raw_terminal_log: 'log',
  terminal_log: 'log',
  stdout: 'log',
  stderr: 'log',
  raw_stdout: 'log',
  raw_stderr: 'log',
  transcript: 'transcript',
  raw_transcript: 'transcript',
  diff: 'diff',
  raw_diff: 'diff',
  patch: 'diff',
  raw_patch: 'diff',
  provider_payload: 'provider_payload',
  raw_provider_payload: 'provider_payload',
  provider_webhook_payload: 'provider_payload',
  provider_comment_body: 'provider_payload',
  raw_webhook: 'provider_payload',
  webhook_payload: 'provider_payload',
  raw_comment: 'provider_payload',
  raw_comments: 'provider_payload',
  comment_body: 'provider_payload',
  prompt: 'transcript',
  raw_prompt: 'transcript',
  durable_asset_url: 'url',
  asset_url: 'url',
  download_url: 'url',
  upload_url: 'url',
  presigned_url: 'url',
  signed_url: 'url',
  url: 'url',
  uri: 'url',
  href: 'url'
}

const LOCAL_PATH_KEYS = new Set([
  'path',
  'local_path',
  'host_path',
  'checkout_path',
  'worktree_path',
  'directory',
  'dir',
  'socket',
  'docker_socket',
  'ssh_agent_socket'
])

type ValueRule = {
  readonly classification: RedactionClassification
  readonly name: string
  /** A `value` group marks the credential within the match; without one the whole match is it. */
  readonly pattern: RegExp
  /** Whether a matched value is one, given the text and where the value starts in it; a rule without it takes every match. */
  readonly holds?: (value: string, matched: string, text: string, start: number) => boolean
}

/**
 * A reference or placeholder a value is written as whole, such as `${GITLAB_TOKEN}` or a Copilot login placeholder,
 * so its braces or `;` stay with it.
 */
const wrappedValue = String.raw`<[A-Za-z][A-Za-z0-9 _.|-]*>|\$\{[^{}\s]*\}|\{\{[^{}]*\}\}|proxy-ep=[A-Za-z0-9.-]+;kitmanref(?:[0-9a-f]{2})+(?![A-Za-z0-9._~+/-])`

/** A word of a placeholder's name: one case, or capitalized, never a mixed-case run like a token's. */
const placeholderWord = '(?:[A-Z]?[a-z]+|[A-Z]+)'

/** A part of a placeholder-like name: a word, or capitalized words run together, then a few digits. */
const placeholderNamePart = `(?:[A-Z]?[a-z]+|[A-Z]+)(?:[A-Z][a-z]+)*[0-9]{0,4}`

const anglePlaceholder = `<${placeholderWord}[0-9]{0,2}(?:[ _.|-]${placeholderWord}[0-9]{0,2})*>`

/** An owner or name in a `secret://owner/name` reference, given as one or as a placeholder for one. */
const secretReferencePart = String.raw`(?:[A-Za-z0-9_.-]+|${anglePlaceholder}|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\{\{\s*[A-Za-z_][A-Za-z0-9_.]*\s*\}\}|\*|…)`

/** A reference such as `secret://team/<name>` that describes Kitman's reference syntax and holds no credential. */
const describedSecretReference = new RegExp(`^secret://${secretReferencePart}/(?:${secretReferencePart})?$`, 'u')

/** The rest of a `secret://owner/name` reference after its `secret:`, which is no `secret: value` assignment. */
const secretReferenceTail = String.raw`(?<=secret:)\/\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?![^\s,;}"')\]\x60])`

/** A whole `secret://owner/name` reference in text, which may name its parts with placeholders. */
const referenceInText = new RegExp(
  String.raw`secret:\/\/${secretReferencePart}\/${secretReferencePart}(?![^\s,;}"')\]\x60])`,
  'gu'
)

/** Whether the span from `start` to `end` of `text` lies in a whole secret reference, which holds no credential. */
function inSecretReference(text: string, start: number, end: number) {
  for (const reference of text.matchAll(referenceInText)) {
    const referenceEnd = reference.index + reference[0].length

    if (reference.index <= start && end <= referenceEnd) return isPlaceholder(unwrapped(reference[0]))
  }

  return false
}

/** A provider token named like a placeholder, such as `ghp_Example123`, never a random mixed-case run like a real one. */
const placeholderTokenName = new RegExp(
  `^<?(?:gh[oprsu]_|github_pat_|glpat-|ksa1\\.|sk-|xox[baprs]-)${placeholderNamePart}(?:[_.-]${placeholderNamePart})*>?$`,
  'u'
)

/** A bearer value has a digit, inner punctuation or a placeholder; prose like "Bearer authentication" has none. */
const bearerValue = /[0-9]|[._~+/:-][A-Za-z0-9]|[<{]/u

const VALUE_RULES: readonly ValueRule[] = [
  {
    classification: 'secret',
    name: 'private-key',
    // The whole block, or to the end of a text cut off inside one: its body is the key.
    pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----(?:[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|[\s\S]*)/u
  },
  {
    classification: 'credential',
    name: 'bearer-token',
    // The value runs on through any placeholder in it, so text appended to one is part of it; a final `.`, `,` or `:`
    // is the sentence's.
    pattern: new RegExp(`\\bBearer\\s+(?<value>(?:${wrappedValue}|[A-Za-z0-9._~+/*:=-])+(?<![.,:]))`, 'iu'),
    holds: value => !isPlaceholder(value) && bearerValue.test(value)
  },
  {
    classification: 'credential',
    name: 'provider-token',
    pattern:
      /(?:^|[^A-Za-z0-9])(?<value><?(?:gh[oprsu]_|github_pat_|glpat-|ksa1\.|sk-[A-Za-z0-9_-]{8,}|xox[baprs]-)[A-Za-z0-9._*-]*[A-Za-z0-9_*-]>?)/u,
    holds: (value, _matched, text, start) =>
      !isPlaceholder(value) &&
      !(placeholderTokenName.test(value) && inSecretReference(text, start, start + value.length))
  },
  {
    classification: 'credential',
    name: 'credential-assignment',
    pattern: new RegExp(
      `(?:api[_ -]?key|secret|token|password)\\s*[:=]\\s*(?!env\\b|file\\b|exec\\b|${secretReferenceTail})(?<value>(?:${wrappedValue}|[^\\s,;{}])+)`,
      'iu'
    ),
    holds: looksLikeCredential
  },
  { classification: 'pii', name: 'email', pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/iu },
  { classification: 'pii', name: 'ssn', pattern: /\b\d{3}-\d{2}-\d{4}\b/u },
  {
    classification: 'pii',
    name: 'phone',
    pattern: /(?:\+\d[\d ()-]{8,}\d|\(\d{3}\)[\d -]{7,}\d|\b\d{3}[ -]\d{3}[ -]\d{4}\b)/u
  },
  { classification: 'pii', name: 'payment-number', pattern: /\b(?:\d[ -]*?){13,19}\b/u },
  { classification: 'url', name: 'url-content', pattern: /\b(?:https?|ftp):\/\/[^\s]+/iu },
  { classification: 'diff', name: 'diff-content', pattern: /(^|\n)diff --git\s/u },
  {
    classification: 'source',
    name: 'source-content',
    pattern: /(^|\n)\s*(?:import|export|const|let|var|function|class)\s+[A-Za-z_$]/u
  },
  {
    classification: 'log',
    name: 'structured-log',
    pattern: /(?:^|\n)\s*\d{4}-\d{2}-\d{2}T\S+\s+(?:ERROR|WARN|INFO|DEBUG)\b/u
  },
  { classification: 'transcript', name: 'transcript-content', pattern: /(?:^|\n)\s*(?:user|assistant|system)\s*:/iu }
]

/** A provider prefix followed by nothing but a mask, such as `glpat-xxxxxxxx`, is a placeholder for one. */
const maskedToken =
  /^(?:gh[oprsu]_|github_pat_|glpat-|ksa1\.|xox[baprs]-|sk-(?:ant-(?:[a-z]+[0-9]*-)?|proj-|or-v[0-9]+-)?)(?:x{4,}|X{4,}|\*{4,})$/u

const placeholders = [
  maskedToken,
  new RegExp(`^${anglePlaceholder}$`, 'u'),
  describedSecretReference,
  /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/u,
  /^\$[A-Za-z_][A-Za-z0-9_]*$/u,
  /^\{\{\s*[A-Za-z_][A-Za-z0-9_.]*\s*\}\}$/u,
  /^%[A-Za-z_][A-Za-z0-9_]*%$/u,
  /^\[REDACTED(?::[a-z_]+)?\]$/u,
  // An environment variable's name, such as GITLAB_TOKEN.
  /^[A-Z][A-Z0-9]*(?:_[A-Z][A-Z0-9]*)+$/u,
  /^([xX*•#.-])\1{2,}$/u,
  /^runner-secret:[A-Z0-9_]+:(?:env|file|exec)$/u
]

/** Whether `value` is wholly a placeholder or a secret reference, which holds no credential. */
const isPlaceholder = (value: string) => placeholders.some(pattern => pattern.test(value)) || isSecretReference(value)

/** A secret- or credential-named value written as a placeholder or reference, such as `token: ${GITLAB_TOKEN}`. */
const holdsNoSecret = <ValueType>(classification: RedactionClassification, value: ValueType) =>
  (classification === 'secret' || classification === 'credential') &&
  RuntimeType.isString(value) &&
  isPlaceholder(value.trim())

/** Quotes and closing punctuation around a value are prose, not part of it. */
const unwrapped = (value: string) => value.replace(/^["'`(]+/u, '').replace(/["'`).]+$/u, '')

/**
 * A value after a credential word, unless it is a placeholder or a secret reference: any value set as `key=value`, as
 * in a query string, or else one with a digit or a long one mixing cases. A plain word such as "kept" in
 * "access token: kept on the host" is prose.
 */
function looksLikeCredential(raw: string, matched: string) {
  const value = unwrapped(raw)

  if (isPlaceholder(raw) || isPlaceholder(value)) return false

  // Matched on a reference's own `secret:`, such as `secret://team/<name>`; checked case-sensitively, unlike the rule.
  if (matched === `secret:${raw}` && isPlaceholder(`secret:${value}`)) return false

  return (
    /^[^\s:=]+=\S/u.test(matched) ||
    (value.length >= 6 && /[0-9]/u.test(value)) ||
    (value.length >= 20 && /[a-z]/u.test(value) && /[A-Z]/u.test(value))
  )
}

type ValueMatch = {
  readonly classification: RedactionClassification
  readonly rule: string
  readonly span: { readonly start: number; readonly end: number }
}

/** The rule's first match the rule holds to be one, with where its value sits in the text. */
function ruleMatch(rule: ValueRule, text: string): ValueMatch | undefined {
  for (const match of text.matchAll(globalPattern(rule))) {
    const value = match.groups?.value ?? match[0]
    const start = match.index + (match.groups?.value === undefined ? 0 : match[0].lastIndexOf(value))

    if (rule.holds !== undefined && !rule.holds(value, match[0], text, start)) continue

    return { classification: rule.classification, rule: rule.name, span: { start, end: start + value.length } }
  }

  return undefined
}

const globalPatterns = new WeakMap<ValueRule, RegExp>()

const globalPattern = (rule: ValueRule) => {
  const known = globalPatterns.get(rule)

  if (known !== undefined) return known
  const pattern = new RegExp(rule.pattern.source, `${rule.pattern.flags}g`)
  globalPatterns.set(rule, pattern)

  return pattern
}

/** The text with every match the rule holds to be one replaced by `[REDACTED:…]`. */
const redactedBy = (text: string, rule: ValueRule) =>
  text.replace(globalPattern(rule), (matched: string, ...rest: unknown[]) => {
    const groups = rest.at(-1)
    const offset = RuntimeType.isObject(groups) ? rest.at(-3) : rest.at(-2)
    const named = RuntimeType.isObject(groups) && groups !== null && 'value' in groups ? groups.value : undefined
    const value = RuntimeType.isString(named) ? named : matched
    const start = (RuntimeType.isNumber(offset) ? offset : 0) + matched.lastIndexOf(value)

    return rule.holds === undefined || rule.holds(value, matched, text, start)
      ? `[REDACTED:${rule.classification}]`
      : matched
  })

/** Names where a Runner finds a secret, and holds none. */
const runnerSecretReference = /^runner-secret:[A-Z0-9_]+:(?:env|file|exec)$/u

/** A URL that carries a credential: userinfo, or a query string such as a presigned signature. */
const credentialUrlRule: ValueRule = {
  classification: 'url',
  name: 'credential-url',
  pattern: /\b(?:https?|ftp):\/\/(?:[^\s/?#]*@|[^\s?#]*\?)[^\s]*/iu
}

/** A URL whose userinfo carries a credential; unlike a query string, never an ordinary link. */
const userinfoUrlRule: ValueRule = {
  classification: 'url',
  name: 'credential-url',
  pattern: /\b(?:https?|ftp):\/\/[^\s/?#]*@[^\s]*/iu
}

const uuidPattern = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu

/** What a value was classified as and, for one its text gave away, the rule and where its match sits. */
type Classified = { readonly classification: RedactionClassification } & Partial<Omit<ValueMatch, 'classification'>>

/**
 * What Kitman may not keep at all, or may not send out. Kitman keeps what its own readers may read, so only secrets,
 * credentials and values it cannot read are classified; `leavesKitman` adds everything else a third party should not get.
 */
export function classifyDurableSurfaceValue<ValueType>(
  key: string,
  value: ValueType,
  options: DurableSurfaceScanOptions = {}
): RedactionClassification | undefined {
  return classifiedValue(key, value, options)?.classification
}

function classifiedValue<ValueType>(
  key: string,
  value: ValueType,
  options: DurableSurfaceScanOptions
): Classified | undefined {
  const classified = classifyAnything(key, value)

  if (options.leavesKitman === true || classified === undefined || keptClassifications.has(classified.classification))
    return classified

  return RuntimeType.isString(value) ? credentialIn(value) : undefined
}

const keptClassifications: ReadonlySet<RedactionClassification> = new Set(['secret', 'credential', 'unknown'])

/** A value kept for its other content can still carry a credential, so its key or first match does not clear it. */
function credentialIn(value: string): Classified | undefined {
  for (const rule of VALUE_RULES) {
    const matched = keptClassifications.has(rule.classification) ? ruleMatch(rule, value) : undefined

    if (matched !== undefined) return matched
  }

  return ruleMatch(credentialUrlRule, value)
}

function classifyAnything<ValueType>(key: string, value: ValueType): Classified | undefined {
  const normalizedKey = normalizeKey(key)

  if (LOCAL_PATH_KEYS.has(normalizedKey) && RuntimeType.isString(value) && isUnsafeLocalPath(value))
    return { classification: 'path' }
  const byKey = KEY_CLASSIFICATION[normalizedKey]

  if (byKey !== undefined) return holdsNoSecret(byKey, value) ? undefined : { classification: byKey }

  if (Array.isArray(value) || isPlainObject(value)) return undefined

  if (!RuntimeType.isString(value)) {
    const unsupported = unsupportedValueClassification(value)

    return unsupported === undefined ? undefined : { classification: unsupported }
  }

  if (REDACTED_PATTERN.test(value.trim())) return undefined

  if ((normalizedKey === 'api_url' || normalizedKey === 'api_base_url') && /^https?:\/\/[^?\s]+$/u.test(value))
    return undefined

  if (runnerSecretReference.test(value)) return undefined

  // A UUID's digits are no phone or card number: one whose last two groups are all digits matched the card rule.
  // It keeps its length, so a match's span still points into the value.
  const masked = value.replace(uuidPattern, uuid => 'u'.repeat(uuid.length))

  for (const rule of VALUE_RULES) {
    const matched = ruleMatch(rule, keptClassifications.has(rule.classification) ? value : masked)

    if (matched !== undefined) return matched
  }

  return undefined
}

/** Longest string a durable surface admits unless the scan passes its own maxTextLength. */
export const durableTextLimit = 1024

export type DurableSurfaceScanOptions = {
  readonly allowCanonicalIds?: boolean
  /** Also classifies personal data, links, paths and pasted content, for what a third party receives. */
  readonly leavesKitman?: boolean
  /** The longest text kept unread as unknown (default 1024); a surface bounded elsewhere passes its own bound. */
  readonly maxTextLength?: number
}

export function scanDurableSurface<ValueType>(
  value: ValueType,
  path = 'surface',
  options: DurableSurfaceScanOptions = {}
): DurableSurfaceScan {
  const findings: RedactionFinding[] = []
  scanValue(value, path, undefined, findings, 0, options)
  const bounded = findings.slice(0, MAX_FINDINGS)
  const unknownFindings = bounded.filter(finding => finding.classification === 'unknown')

  return {
    contractVersion: DurableSurfaceContractVersion,
    clean: bounded.length === 0,
    findings: bounded,
    unknownFindings
  }
}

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

/** Names the rule only; the finding's value never goes back to the caller. */
const redactionFindingReason = (finding: RedactionFinding, maxTextLength: number) =>
  finding.rule === 'unbounded-text'
    ? `is longer than ${maxTextLength} characters`
    : finding.rule === 'unsupported-value'
      ? 'holds a value that is not text, a number, a boolean or null'
      : `looks like ${classificationNames[finding.classification]}${spanOf(finding)}${ruleHint(finding.rule)}`

/**
 * Why `value` cannot be kept at `path` under the durable-surface rule (`scanDurableSurface`), naming each offending
 * part and rule without echoing its value; undefined when clean.
 */
export function durableSurfaceRefusal<ValueType>(
  value: ValueType,
  path: string,
  options: DurableSurfaceScanOptions = {}
): string | undefined {
  const scan = scanDurableSurface(value, path, options)

  if (scan.clean) return undefined
  const maxTextLength = options.maxTextLength ?? durableTextLimit

  return scan.findings
    .slice(0, 5)
    .map(finding => `${finding.path} ${redactionFindingReason(finding, maxTextLength)}`)
    .join('; ')
}

export function assertDurableSurfaceClean<ValueType>(value: ValueType, path = 'surface'): void {
  const scan = scanDurableSurface(value, path)

  if (!scan.clean) throw new DurableSurfaceScanError(scan.findings)
}

export function redactDurableSurface<ValueType>(
  value: ValueType,
  path = 'surface',
  options: DurableSurfaceScanOptions = {}
): RedactedDurableSurface {
  const findings: RedactionFinding[] = []
  const redacted = redactValue(value, path, undefined, findings, 0, options)
  const bounded = findings.slice(0, MAX_FINDINGS)

  const scan: DurableSurfaceScan = {
    contractVersion: DurableSurfaceContractVersion,
    clean: bounded.length === 0,
    findings: bounded,
    unknownFindings: bounded.filter(finding => finding.classification === 'unknown')
  }

  return { value: redacted, findings: bounded, scan }
}

function scanValue<ValueType>(
  value: ValueType,
  path: string,
  key: string | undefined,
  findings: RedactionFinding[],
  depth: number,
  options: DurableSurfaceScanOptions = {}
): void {
  if (findings.length >= MAX_FINDINGS) return

  if (depth > MAX_DEPTH) {
    findings.push(finding(path, 'unknown', value, 'max-depth'))

    return
  }

  if (RuntimeType.isString(value) && REDACTED_PATTERN.test(value.trim())) return

  if (key !== undefined) {
    const normalizedKey = normalizeKey(key)
    const classified = classifiedValue(key, value, options)
    const keyClassification = classified?.classification

    if (
      (keyClassification === undefined || keyClassification === 'pii') &&
      options.allowCanonicalIds === true &&
      LIVE_CANONICAL_ID_KEYS.has(normalizedKey) &&
      RuntimeType.isString(value) &&
      CANONICAL_ID_PATTERN.test(value) &&
      /[A-Za-z]/u.test(value)
    )
      return

    if (classified !== undefined) {
      findings.push(classifiedFinding(path, classified, value))

      return
    }
  }

  if (Array.isArray(value)) {
    value.forEach((item, index) => scanValue(item, `${path}[${index}]`, undefined, findings, depth + 1, options))

    return
  }

  if (isPlainObject(value)) {
    for (const [childKey, child] of Object.entries(value))
      scanValue(child, `${path}.${childKey}`, childKey, findings, depth + 1, options)

    return
  }

  const classified = classifiedValue(key ?? path, value, options)

  if (classified !== undefined) findings.push(classifiedFinding(path, classified, value))
  else if (RuntimeType.isString(value) && value.length > (options.maxTextLength ?? durableTextLimit))
    findings.push(finding(path, 'unknown', value, 'unbounded-text'))
}

function redactValue<ValueType>(
  value: ValueType,
  path: string,
  key: string | undefined,
  findings: RedactionFinding[],
  depth: number,
  options: DurableSurfaceScanOptions
): JsonValue {
  if (depth > MAX_DEPTH) {
    findings.push(finding(path, 'unknown', value, 'max-depth'))

    return '[REDACTED:unknown]'
  }

  if (key !== undefined) {
    const classified = classifiedValue(key, value, options)

    if (classified !== undefined) {
      if (RuntimeType.isString(value) && REDACTED_PATTERN.test(value.trim())) return value
      findings.push(classifiedFinding(path, classified, value))

      return `[REDACTED:${classified.classification}]`
    }
  }

  if (Array.isArray(value))
    return value.map((item, index) => redactValue(item, `${path}[${index}]`, undefined, findings, depth + 1, options))

  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).flatMap(([childKey, child]) =>
        child === undefined
          ? []
          : [[childKey, redactValue(child, `${path}.${childKey}`, childKey, findings, depth + 1, options)]]
      )
    )
  }

  const classified = classifiedValue(key ?? path, value, options)

  if (classified !== undefined) {
    if (RuntimeType.isString(value) && REDACTED_PATTERN.test(value.trim())) return value
    findings.push(classifiedFinding(path, classified, value))

    return `[REDACTED:${classified.classification}]`
  }

  if (value === undefined) return null

  if (RuntimeType.isNumber(value) && !Number.isFinite(value)) {
    findings.push(finding(path, 'unknown', value, 'non-finite-number'))

    return '[REDACTED:unknown]'
  }

  if (value !== null && !RuntimeType.isString(value) && !RuntimeType.isNumber(value) && !RuntimeType.isBoolean(value)) {
    findings.push(finding(path, 'unknown', value, 'unsupported-value'))

    return '[REDACTED:unknown]'
  }

  if (RuntimeType.isString(value) && value.length > (options.maxTextLength ?? durableTextLimit)) {
    findings.push(finding(path, 'unknown', value, 'unbounded-text'))

    return '[REDACTED:unknown]'
  }

  return RuntimeType.toJsonValue(value)
}

function finding<ValueType>(
  path: string,
  classification: RedactionClassification,
  value: ValueType,
  rule = 'classified-key'
): RedactionFinding {
  return {
    path: boundText(path, 512),
    classification,
    rule,
    preview: '[REDACTED]',
    sha256: sha256(canonicalJson(value))
  }
}

const classifiedFinding = <ValueType>(path: string, classified: Classified, value: ValueType): RedactionFinding => ({
  ...finding(path, classified.classification, value, classified.rule),
  ...(classified.span === undefined ? undefined : { span: classified.span })
})

function isUnsafeLocalPath(value: string) {
  return (
    value.startsWith('/') ||
    value.startsWith('~') ||
    value.includes('/.ssh') ||
    value.includes('/.config') ||
    value.includes('docker.sock')
  )
}

function unsupportedValueClassification<ValueType>(value: ValueType): RedactionClassification | undefined {
  if (
    value !== null &&
    value !== undefined &&
    !RuntimeType.isString(value) &&
    !RuntimeType.isNumber(value) &&
    !RuntimeType.isBoolean(value)
  )
    return 'unknown'

  return undefined
}

/** Normalized keys by key. Scanned keys and telemetry paths repeat on every request. */
const normalizedKeys = new Map<string, string>()

// ponytail: cleared when full; an LRU if key churn ever evicts the hot entries.
const MaxRememberedKeys = 4_096

function normalizeKey(value: string) {
  const remembered = normalizedKeys.get(value)

  if (remembered !== undefined) return remembered

  const normalized = value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .toLowerCase()

  if (normalizedKeys.size >= MaxRememberedKeys) normalizedKeys.clear()
  normalizedKeys.set(value, normalized)

  return normalized
}

function boundText(value: string, max: number) {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

type PlainObject = { readonly [key: string]: JsonValue }

function isPlainObject<ValueType>(value: ValueType): value is ValueType & PlainObject {
  if (!RuntimeType.isObject(value) || value === null) return false
  const prototype = Object.getPrototypeOf(value)

  return prototype === Object.prototype || prototype === null
}

function canonicalJson<ValueType>(value: ValueType): string {
  if (value === null) return 'null'

  if (RuntimeType.isString(value)) return JSON.stringify(value)

  if (RuntimeType.isNumber(value) || RuntimeType.isBoolean(value)) return String(value)

  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`

  if (isPlainObject(value))
    return `{${Object.keys(value)
      .sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`

  return `[unsupported:${Object.prototype.toString.call(value)}]`
}

export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input)
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLength)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  const bitLength = bytes.length * 8
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000))
  view.setUint32(padded.length - 4, bitLength >>> 0)

  const constants = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
    0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
    0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
    0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
    0xc67178f2
  ]

  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
  ])

  const words = new Uint32Array(64)

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let index = 0; index < 16; index++) words[index] = view.getUint32(offset + index * 4)

    for (let index = 16; index < 64; index++) {
      const x = requiredWord(words, index - 15)
      const y = requiredWord(words, index - 2)
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10)
      words[index] = (requiredWord(words, index - 16) + s0 + requiredWord(words, index - 7) + s1) >>> 0
    }

    let a = requiredWord(hash, 0)
    let b = requiredWord(hash, 1)
    let c = requiredWord(hash, 2)
    let d = requiredWord(hash, 3)
    let e = requiredWord(hash, 4)
    let f = requiredWord(hash, 5)
    let g = requiredWord(hash, 6)
    let h = requiredWord(hash, 7)

    for (let index = 0; index < 64; index++) {
      const sigma1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const choice = (e & f) ^ (~e & g)
      const temp1 = (h + sigma1 + choice + requiredWord(constants, index) + requiredWord(words, index)) >>> 0
      const sigma0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const majority = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (sigma0 + majority) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }

    hash[0] = (requiredWord(hash, 0) + a) >>> 0
    hash[1] = (requiredWord(hash, 1) + b) >>> 0
    hash[2] = (requiredWord(hash, 2) + c) >>> 0
    hash[3] = (requiredWord(hash, 3) + d) >>> 0
    hash[4] = (requiredWord(hash, 4) + e) >>> 0
    hash[5] = (requiredWord(hash, 5) + f) >>> 0
    hash[6] = (requiredWord(hash, 6) + g) >>> 0
    hash[7] = (requiredWord(hash, 7) + h) >>> 0
  }

  return [...hash].map(word => word.toString(16).padStart(8, '0')).join('')
}

const sha256 = sha256Hex

function requiredWord(values: ArrayLike<number>, index: number): number {
  const value = values[index]

  if (value === undefined) throw new Error(`SHA-256 word index ${index} is out of bounds`)

  return value
}

const CREDENTIAL_RULES = VALUE_RULES.filter(
  rule => rule.classification === 'secret' || rule.classification === 'credential'
)

const RESPONSE_RULES: readonly ValueRule[] = [...CREDENTIAL_RULES, credentialUrlRule]

/**
 * A response to a caller already authorized to read it, such as a Code Mode result: every secret and credential
 * is replaced where it stands, by its key or by its text, and everything else stays readable. A failure that names
 * a path, a host or `git@…` is the caller's to read; what is stored durably goes through `redactDurableSurface`.
 */
export function redactResponseSurface<ValueType>(value: ValueType): JsonValue {
  return redactResponseValue(value, undefined, 0)
}

function redactResponseValue<ValueType>(value: ValueType, key: string | undefined, depth: number): JsonValue {
  if (depth > MAX_DEPTH) return '[REDACTED:unknown]'

  const byKey = key === undefined ? undefined : KEY_CLASSIFICATION[normalizeKey(key)]

  if (
    (byKey === 'secret' || byKey === 'credential') &&
    value !== null &&
    value !== undefined &&
    !holdsNoSecret(byKey, value)
  )
    return RuntimeType.isString(value) && REDACTED_PATTERN.test(value.trim()) ? value : `[REDACTED:${byKey}]`

  if (Array.isArray(value)) return value.map(item => redactResponseValue(item, undefined, depth + 1))

  if (isPlainObject(value))
    return Object.fromEntries(
      Object.entries(value).flatMap(([childKey, child]) =>
        child === undefined ? [] : [[childKey, redactResponseValue(child, childKey, depth + 1)]]
      )
    )

  if (RuntimeType.isString(value))
    return runnerSecretReference.test(value) ? value : RESPONSE_RULES.reduce<string>(redactedBy, value)

  if (value === undefined || (RuntimeType.isNumber(value) && !Number.isFinite(value))) return null

  if (value === null || RuntimeType.isNumber(value) || RuntimeType.isBoolean(value)) return value

  return '[REDACTED:unknown]'
}

/** Command output with secrets and credentials replaced; other content stays readable. */
export function redactCredentials(output: string): string {
  return CREDENTIAL_RULES.reduce(redactedBy, output)
}

/** Text with its secrets, credentials and credential-carrying URLs replaced; everything else stays readable. */
export function redactCredentialText(text: string): string {
  return RESPONSE_RULES.reduce(redactedBy, text)
}

export function redactedOutputTail(output: string, maxChars = 4_000): string {
  const redacted = redactCredentials(output)

  return redacted.length <= maxChars ? redacted : redacted.slice(-maxChars)
}

/** 1-based; never the values. */
export function credentialLines(text: string): readonly number[] {
  const lines = new Set<number>()

  for (const rule of [...CREDENTIAL_RULES, userinfoUrlRule])
    for (const match of text.matchAll(globalPattern(rule))) {
      const value = match.groups?.value ?? match[0]
      const start = match.index + (match.groups?.value === undefined ? 0 : match[0].lastIndexOf(value))

      if (rule.holds === undefined || rule.holds(value, match[0], text, start))
        lines.add(text.slice(0, start).split('\n').length)
    }

  return [...lines].toSorted((left, right) => left - right)
}

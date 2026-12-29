import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { isJsonObject, isString, type JsonObject, type JsonValue } from './runtime-type'
import { formatBytes, storageLimitWords } from './storage'

export const RunFileRefusalReasons = ['type', 'too_large', 'too_many', 'quota', 'name_taken'] as const

export type RunFileRefusalReason = (typeof RunFileRefusalReasons)[number]

export const isRunFileRefusalReason = (reason: string): reason is RunFileRefusalReason =>
  RunFileRefusalReasons.some(known => known === reason)

/** Why Kitman refused a file, in the words every reader shows. */
export const runFileRefusalWords = (refusal: {
  readonly reason: RunFileRefusalReason
  readonly limit?: number
  readonly actual?: number
}) => {
  switch (refusal.reason) {
    case 'type':
      return 'Kitman keeps images, videos, HTML, text, logs, PDFs and archives as Run Files; return structured data in an Output or an artifact'
    case 'too_large':
      return `Over ${storageLimitWords.file(refusal.limit ?? 0)}: ${formatBytes(refusal.actual ?? 0)}`
    case 'too_many':
      return `Over ${storageLimitWords.run(refusal.limit ?? 0)}: this would be file ${refusal.actual}`
    case 'quota':
      return `Over the Workspace's ${storageLimitWords.quota(refusal.limit ?? 0)}: it would hold ${formatBytes(refusal.actual ?? 0)}`
    case 'name_taken':
      return 'The Step already kept a different file under this name'
  }
}

/** The try a check's file is from, when its verification was tried more than once: each try names its files alike. */
export const runFileTryWords = ({ verificationAttempt = 1 }: Pick<RunFileView, 'verificationAttempt'>) =>
  verificationAttempt > 1 ? [`try ${verificationAttempt}`] : []

/** A file Kitman would not keep, with the limit it hit and the number that hit it. */
export class RunFileRefused extends Schema.TaggedError<RunFileRefused>()('RunFileRefused', {
  reason: Schema.Literals(RunFileRefusalReasons),
  limit: Schema.optionalKey(Schema.Int),
  actual: Schema.optionalKey(Schema.Int)
}) {
  override get message() {
    return runFileRefusalWords(this)
  }
}

/** Kitman refuses a type it does not keep, and checks the leading bytes of the rest. */
const contentTypes = new Map([
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['webp', 'image/webp'],
  ['gif', 'image/gif'],
  ['webm', 'video/webm'],
  ['mp4', 'video/mp4'],
  ['html', 'text/html'],
  ['htm', 'text/html'],
  ['txt', 'text/plain'],
  ['log', 'text/x-log'],
  ['pdf', 'application/pdf'],
  ['zip', 'application/zip'],
  ['gz', 'application/gzip'],
  ['tgz', 'application/gzip'],
  ['zst', 'application/zstd'],
  ['tar', 'application/x-tar'],
  ['json', 'application/json'],
  ['xml', 'application/xml'],
  ['ndjson', 'application/x-ndjson'],
  ['jsonl', 'application/x-ndjson'],
  ['csv', 'text/csv']
])

/** A Harness session's checkpoint file, named for the format its Runner packed it in; an older Runner packs gzip. */
export const checkpointSessionFile = (format: 'zstd' | 'gzip' = 'gzip') =>
  format === 'zstd'
    ? ({ name: 'session.zst', contentType: 'application/zstd' } as const)
    : ({ name: 'session.gz', contentType: 'application/gzip' } as const)

export const runFileContentType = (name: string) =>
  contentTypes.get(name.split('.').at(-1)?.toLowerCase() ?? '') ?? 'application/octet-stream'

export const RunFileKinds = ['image', 'video', 'html', 'text', 'other'] as const

/** How a Run File's object is stored: `zstd` is Compression's framed zstd, read at any offset; without one, as made. */
export const RunFileEncodings = ['zstd'] as const

export type RunFileEncoding = (typeof RunFileEncodings)[number]

/** The bytes a file holds once read, whatever it takes in storage. */
export const runFileContentBytes = (file: { readonly byteSize: number; readonly contentBytes?: number | undefined }) =>
  file.contentBytes ?? file.byteSize

const compressedContentTypes = new Set([
  'text/plain',
  'text/x-log',
  'application/xml',
  'text/xml',
  'application/json',
  'application/x-ndjson',
  'text/csv'
])

/** Text and structured check results a maker stores as framed zstd; HTML stays as made, since browsers open it from storage. */
export const isStoredCompressed = (contentType: string) =>
  compressedContentTypes.has(contentType.split(';')[0]?.trim().toLowerCase() ?? '')

/** How a maker stored a file's bytes: `byteSize` and `sha256` are then the stored object's, `contentBytes` what it holds. */
const StoredEncoding = {
  encoding: Schema.optionalKey(Schema.Literals(RunFileEncodings)),
  contentBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
}

export const RunFileStatuses = [
  'uploading',
  'available',
  'rejected',
  'refused',
  'removing',
  'removed',
  'expired'
] as const

/** A Run File as its maker sees it; its key stays in Kitman. */
export const RunFileRecord = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  step: Schema.String,
  name: Schema.String,
  caption: Schema.optionalKey(Schema.String),
  contentType: Schema.String,
  kind: Schema.Literals(RunFileKinds),
  byteSize: Schema.Int,
  sha256: Schema.String,
  ...StoredEncoding,
  status: Schema.Literals(RunFileStatuses)
})

export type RunFileRecord = typeof RunFileRecord.Type

export const RunFileMakers = ['program', 'agent', 'check'] as const

/** A Run File as people and Loops read it; its key stays in Kitman. */
export const RunFileView = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  step: Schema.String,
  stepAttemptId: Schema.optionalKey(Schema.String),
  verificationId: Schema.optionalKey(Schema.String),
  /** The verification's try that kept it, from 1. */
  verificationAttempt: Schema.optionalKey(Schema.Int),
  madeBy: Schema.Literals(RunFileMakers),
  name: Schema.String,
  caption: Schema.optionalKey(Schema.String),
  kind: Schema.Literals(RunFileKinds),
  contentType: Schema.String,
  /** The bytes the file takes in storage, which its Workspace's quota counts. */
  byteSize: Schema.Int,
  sha256: Schema.String,
  ...StoredEncoding,
  status: Schema.Literals(RunFileStatuses),
  reason: Schema.optionalKey(Schema.String),
  /** A refused file's limit and the number that passed it, as `RunFileRefused` gave them. */
  limit: Schema.optionalKey(Schema.Int),
  actual: Schema.optionalKey(Schema.Int),
  removedBy: Schema.optionalKey(Schema.String),
  removedAt: Schema.optionalKey(Timestamp),
  createdAt: Timestamp
})

export type RunFileView = typeof RunFileView.Type

/** Without access to the content of the Run's repositories, only how many files it kept. */
export const RunFileList = Schema.Union([
  Schema.Struct({ files: Schema.Array(RunFileView) }),
  Schema.Struct({ count: Schema.Int })
])

export type RunFileList = typeof RunFileList.Type

/** A Run File a Task keeps as evidence, with the Run that made it and filed the Task. */
export const TaskEvidenceFile = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  name: Schema.String,
  caption: Schema.optionalKey(Schema.String),
  contentType: Schema.String,
  kind: Schema.Literals(RunFileKinds),
  status: Schema.Literals(RunFileStatuses)
})

export type TaskEvidenceFile = typeof TaskEvidenceFile.Type

/** Without access to the filing Run's Transcript, only how many files the Task keeps as evidence. */
export const TaskEvidence = Schema.Union([
  Schema.Struct({ files: Schema.Array(TaskEvidenceFile) }),
  Schema.Struct({ count: Schema.Int })
])

export type TaskEvidence = typeof TaskEvidence.Type

export const RunFileUrlsRequest = Schema.Struct({
  ids: Schema.Array(Id).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  use: Schema.Literals(['view', 'download'])
})

export type RunFileUrlsRequest = typeof RunFileUrlsRequest.Type

/** The most of a Run File's text one read returns. */
export const maxRunFileTextBytes = 256 * 1024

/** Which bytes of a text Run File to read: `length` (64 KiB by default) from `offset`, or the file's end without one. */
export const RunFileTextRequest = Schema.Struct({
  offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  length: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxRunFileTextBytes })))
})

export type RunFileTextRequest = typeof RunFileTextRequest.Type

/** Part of a text Run File, such as a check's log: the bytes from `offset` to `end` of its content, redacted. */
export const RunFileText = Schema.Struct({
  file: RunFileView,
  offset: Schema.Int,
  end: Schema.Int,
  text: Schema.String
})

export type RunFileText = typeof RunFileText.Type

/** Why a person removed a file, for the note the Run keeps. */
export const RunFileRemoveRequest = Schema.Struct({
  note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500)))
})

export type RunFileRemoveRequest = typeof RunFileRemoveRequest.Type

export const RunFileUrl = Schema.Struct({
  id: Schema.String,
  url: Schema.String,
  expiresAt: Timestamp,
  /** Set when the link downloads the file as stored, compressed: framed zstd, which `zstd -d` decompresses. */
  encoding: Schema.optionalKey(Schema.Literal('zstd'))
})

export const RunFileUrls = Schema.Struct({ urls: Schema.Array(RunFileUrl) })

export type RunFileUrls = typeof RunFileUrls.Type

const PresignedRequest = {
  url: Schema.String,
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  expiresAt: Schema.String
}

export const RunFilePartUrl = Schema.Struct({ partNumber: Schema.Int, ...PresignedRequest })

/** Where a maker PUTs a file's bytes: one URL, or one per part of `partSize` bytes. */
export const RunFileUpload = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('single'), ...PresignedRequest }),
  Schema.Struct({ kind: Schema.Literal('multipart'), partSize: Schema.Int, parts: Schema.Array(RunFilePartUrl) })
])

export type RunFileUpload = typeof RunFileUpload.Type

export const UploadedRunFilePart = Schema.Struct({ partNumber: Schema.Int, etag: Schema.String })

/** A Run File an Output cites, as Kitman holds it. */
export type CitedRunFile = {
  readonly id: string
  readonly runId: string
  readonly status: (typeof RunFileStatuses)[number]
  readonly purpose: 'evidence' | 'checkpoint'
}

/** The schema the SDK's `RunFile` writes: an object of one string, `runFile`. */
const isRunFileSchema = (schema: JsonObject) =>
  isJsonObject(schema.properties) &&
  Object.keys(schema.properties).length === 1 &&
  isJsonObject(schema.properties.runFile) &&
  schema.properties.runFile.type === 'string'

const pointer = (field: string, key: string | number) =>
  `${field}/${String(key).replaceAll('~', '~0').replaceAll('/', '~1')}`

/** The Run Files an Output cites, by the field its schema places each in. */
export function runFileReferences(
  schema: JsonObject,
  output: JsonValue
): readonly { readonly field: string; readonly id: string }[] {
  const definitions = isJsonObject(schema.$defs) ? schema.$defs : {}
  const found = new Map<string, string>()

  const visit = (node: JsonValue | undefined, value: JsonValue | undefined, field: string): void => {
    if (!isJsonObject(node) || value === undefined) return

    if (isString(node.$ref) && node.$ref.startsWith('#/$defs/'))
      return visit(definitions[node.$ref.slice('#/$defs/'.length)], value, field)

    for (const branches of [node.anyOf, node.oneOf, node.allOf])
      if (Array.isArray(branches)) for (const branch of branches) visit(branch, value, field)

    if (isRunFileSchema(node) && isJsonObject(value) && isString(value.runFile)) {
      found.set(field, value.runFile)

      return
    }

    if (Array.isArray(value)) {
      const prefix = Array.isArray(node.prefixItems) ? node.prefixItems : []

      value.forEach((item, index) => visit(prefix[index] ?? node.items, item, pointer(field, index)))
    } else if (isJsonObject(value)) {
      const properties = isJsonObject(node.properties) ? node.properties : {}

      for (const [key, item] of Object.entries(value))
        visit(Object.hasOwn(properties, key) ? properties[key] : node.additionalProperties, item, pointer(field, key))
    }
  }

  visit(schema, output, '')

  return Array.from(found, ([field, id]) => ({ field: field || '/', id }))
}

/** A file a Step's agent keeps on the Run; Kitman names its Step and attempt. */
export const StepRunFileRequest = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  caption: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1_000))),
  contentType: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  byteSize: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  ...StoredEncoding
})

export const RunFileSlotted = Schema.Struct({ file: RunFileRecord, upload: Schema.optionalKey(RunFileUpload) })

/** A Run File a Step's agent reads, and where it downloads it as stored. */
export const StepRunFile = Schema.Struct({ file: RunFileView, url: Schema.String, expiresAt: Timestamp })

export type StepRunFile = typeof StepRunFile.Type

export const RunFileSearchModes = ['text', 'regex'] as const

export type RunFileSearchMode = (typeof RunFileSearchModes)[number]

/** Query across a Workspace's available text Run Files, by literal text or regex. */
export const RunFileSearchQuery = Schema.Struct({
  q: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)),
  mode: Schema.optionalKey(Schema.Literals(RunFileSearchModes)),
  caseSensitive: Schema.optionalKey(Schema.Boolean),
  /** Task id or key (e.g. KIT-42). */
  task: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  runId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  loop: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  check: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  /** Run status or check status (`passed` | `failed`). */
  status: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
  since: Schema.optionalKey(Timestamp),
  until: Schema.optionalKey(Timestamp),
  name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)))
})

export type RunFileSearchQuery = typeof RunFileSearchQuery.Type

export const RunFileSearchFile = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  name: Schema.String,
  step: Schema.String,
  verificationAttempt: RunFileView.fields.verificationAttempt,
  madeBy: Schema.Literals(RunFileMakers),
  contentType: Schema.String,
  byteSize: Schema.Int,
  ...StoredEncoding,
  createdAt: Timestamp
})

export const RunFileSearchRun = Schema.Struct({
  id: Schema.String,
  loopId: Schema.String,
  status: Schema.String,
  taskId: Schema.optionalKey(Schema.String),
  taskKey: Schema.optionalKey(Schema.String),
  parentRunId: Schema.optionalKey(Schema.String)
})

export const RunFileSearchCheck = Schema.Struct({
  name: Schema.String,
  status: Schema.Literals(['passed', 'failed']),
  evidenceId: Schema.String
})

/** One matched line inside a Run File, with its file, Run, optional check, line number, byte offset and web link. */
export const RunFileSearchMatch = Schema.Struct({
  file: RunFileSearchFile,
  run: RunFileSearchRun,
  check: Schema.optionalKey(RunFileSearchCheck),
  lineNumber: Schema.Int,
  byteOffset: Schema.Int,
  line: Schema.String,
  link: Schema.String
})

export type RunFileSearchMatch = typeof RunFileSearchMatch.Type

export const RunFileSearchResult = Schema.Struct({
  matches: Schema.Array(RunFileSearchMatch),
  filesScanned: Schema.Int,
  hasMore: Schema.Boolean,
  nextCursor: Schema.optionalKey(Schema.String),
  /** Set when the request read as many bytes, or matched for as long, as one may; the search goes on from `nextCursor`. */
  stoppedBy: Schema.optionalKey(Schema.Literals(['bytes', 'time']))
})

export type RunFileSearchResult = typeof RunFileSearchResult.Type

/** Retrospective query over failed tests recorded from JUnit reports and check output. */
export const CheckTestFailuresQuery = Schema.Struct({
  task: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  runId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  loop: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  check: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  repoBindingId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  test: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))),
  since: Schema.optionalKey(Timestamp),
  until: Schema.optionalKey(Timestamp),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))
})

export type CheckTestFailuresQuery = typeof CheckTestFailuresQuery.Type

export const CheckTestFailureSample = Schema.Struct({
  runId: Schema.String,
  taskId: Schema.optionalKey(Schema.String),
  taskKey: Schema.optionalKey(Schema.String),
  loopId: Schema.String,
  evidenceId: Schema.String,
  occurredAt: Timestamp,
  fileId: Schema.optionalKey(Schema.String),
  fileName: Schema.optionalKey(Schema.String),
  link: Schema.String
})

export type CheckTestFailureSample = typeof CheckTestFailureSample.Type

export const CheckTestFailureSummary = Schema.Struct({
  testName: Schema.String,
  checkName: Schema.String,
  failureCount: Schema.Int,
  runCount: Schema.Int,
  firstFailedAt: Timestamp,
  lastFailedAt: Timestamp,
  latestRunId: Schema.String,
  latestLink: Schema.String,
  recent: Schema.Array(CheckTestFailureSample)
})

export type CheckTestFailureSummary = typeof CheckTestFailureSummary.Type

export const CheckTestFailuresResult = Schema.Struct({
  failures: Schema.Array(CheckTestFailureSummary),
  total: Schema.Int,
  /** Set when the query read as many failed check results as one may, newest first; narrow it to count older ones. */
  stoppedBy: Schema.optionalKey(Schema.Literals(['results'])),
  /** JUnit reports left unread as too large, past the query's byte budget or unreadable; their checks count only the failed tests their summary holds. */
  reportsUnread: Schema.optionalKey(Schema.Int)
})

export type CheckTestFailuresResult = typeof CheckTestFailuresResult.Type

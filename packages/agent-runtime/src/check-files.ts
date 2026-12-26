import { runFileContentType } from '@kitman/core'

const keptCheckFileContentTypes = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'video/webm',
  'video/mp4',
  'text/html',
  'text/plain',
  'text/x-log',
  'application/xml',
  'text/xml',
  'application/json',
  'application/x-ndjson',
  'text/csv',
  'application/pdf',
  'application/zip',
  'application/gzip',
  'application/zstd',
  'application/x-tar'
])

/** File types a check can keep as Run Files, including JUnit XML and structured JSON/NDJSON/CSV results. */
export const isKeepableCheckFile = (name: string) => keptCheckFileContentTypes.has(runFileContentType(name))

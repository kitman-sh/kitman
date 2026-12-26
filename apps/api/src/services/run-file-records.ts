import type { PresignedUrl, RunFile, RunFileUpload } from '@kitman/application'
import { RunFileRefused, type RunFileRecord, type RunFileSearchResult } from '@kitman/core'
import * as Schema from 'effect/Schema'

export const runFileRecord = (file: RunFile): RunFileRecord => ({
  id: file.id,
  runId: file.runId,
  step: file.step,
  name: file.name,
  ...(file.caption === undefined ? undefined : { caption: file.caption }),
  contentType: file.contentType,
  kind: file.kind,
  byteSize: file.byteSize,
  sha256: file.sha256,
  status: file.status
})

export const presigned = (url: PresignedUrl) => ({
  url: url.url,
  ...(url.headers === undefined ? undefined : { headers: url.headers }),
  expiresAt: url.expiresAt.toISOString()
})

export const uploadRecord = (upload: RunFileUpload) =>
  upload.kind === 'single'
    ? { kind: 'single' as const, ...presigned(upload) }
    : {
        kind: 'multipart' as const,
        partSize: upload.partSize,
        parts: upload.parts.map(part => ({ partNumber: part.partNumber, ...presigned(part) }))
      }

export const isRefused = Schema.is(RunFileRefused)

/** A search's audit entry: the files whose lines it returned, as reading part of each. */
export const searchAudit = (workspaceId: string, result: RunFileSearchResult) => ({
  action: 'run_file_read' as const,
  entityType: 'workspace',
  entityId: workspaceId,
  metadata: {
    search: true,
    fileIds: [...new Set(result.matches.map(match => match.file.id))],
    runIds: [...new Set(result.matches.map(match => match.run.id))],
    filesScanned: result.filesScanned
  }
})

/** A test failure query's audit entry: the kept JUnit reports it read. */
export const testFailuresAudit = (workspaceId: string, fileIds: readonly string[]) => ({
  action: 'run_file_read' as const,
  entityType: 'workspace',
  entityId: workspaceId,
  metadata: { testFailures: true, fileIds: [...fileIds] }
})

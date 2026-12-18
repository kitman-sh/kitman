import { describe, expect, it } from '@effect/vitest'
import { checkpointSessionFile, runFileContentType } from './run-file'

describe('checkpointSessionFile', () => {
  it('names a zstd session for its format, and a session from a Runner that names none as gzip', () => {
    expect(checkpointSessionFile('zstd')).toEqual({ name: 'session.zst', contentType: 'application/zstd' })
    expect(checkpointSessionFile()).toEqual({ name: 'session.gz', contentType: 'application/gzip' })
    expect(runFileContentType(checkpointSessionFile('zstd').name)).toBe('application/zstd')
  })
})

import { describe, expect, it } from 'vitest'
import { harnessErrorDiagnosis, loggedErrors } from './harness-error-diagnosis'

describe('harness error diagnosis', () => {
  it("reads a glog's errors and lines naming an error ID, filtering benign startup noise, each once and latest last", () => {
    const log = [
      'I1129 18:10:00.000000       1 server.go:2812] Starting language server',
      'E1129 18:10:00.100000      74 server.go:3397] Failed to read conversations directory',
      'E1129 18:10:00.200000      74 watcher.go:91] skipping empty or temp file: /tmp/foo.tmp',
      'E1129 18:10:00.300000      74 server.go:3397] Failed to connect to backend',
      'W1129 18:12:00.000000      80 client.go:40] Retrying request (error ID: 1a2b)',
      'W1129 18:12:00.500000      80 cache.go:169] Singleflight refresh failed',
      'E1129 18:10:00.300000      74 server.go:3397] Failed to connect to backend',
      'E1129 18:12:01.000000      74 planner.go:91] UNAVAILABLE: 503',
      'not a glog line E1129'
    ].join('\n')

    expect(loggedErrors(log)).toEqual([
      'Retrying request (error ID: 1a2b)',
      'Failed to connect to backend',
      'UNAVAILABLE: 503'
    ])
  })

  it('leaves out a piece too long to send whole, and keeps the latest errors that fit', () => {
    const long = 'x'.repeat(2_001)

    expect(harnessErrorDiagnosis({ sessionError: long, loggedErrors: [] })).toBe(
      "Its session's last error: [2001 characters left out]"
    )

    const errors = Array.from({ length: 8 }, (_, index) => `${index}`.repeat(1_500))
    const said = harnessErrorDiagnosis({ loggedErrors: errors }) ?? ''

    expect(said.length).toBeLessThanOrEqual(8_000)
    expect(said).toContain(errors[7])
    expect(said).not.toContain(errors[0])
    expect(harnessErrorDiagnosis({ loggedErrors: [] })).toBeUndefined()
  })
})

import { commandTextLimit, type DeployOutcome, type Redact } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { toDate } from '@kitman/core/time'
import { describe, expect, test } from 'vitest'
import { redactedDeployOutcome } from './program-run/verifications'
import { failedDeploysOf } from './run-operations'

const at = toDate('2026-12-30T12:00:00.000Z')

const row = (overrides: Partial<Parameters<typeof failedDeploysOf>[0][number]>) => ({
  id: 'verification-1',
  step: 'run/command',
  commandJson: null,
  deployJson: null,
  resultJson: null,
  completedAt: at,
  createdAt: at,
  ...overrides
})

describe('failedDeploysOf', () => {
  test('keeps the redacted output tail of a failed deploy command and skips successful or unrelated commands', () => {
    const failed = failedDeploysOf([
      row({
        id: 'v-ok',
        commandJson: { run: 'deploy' },
        resultJson: { status: 'exited', exitCode: 0, lastLine: 'ok', outputTail: 'deployed', durationMs: 100 }
      }),
      row({
        id: 'v-other',
        commandJson: { run: 'smoke' },
        resultJson: { status: 'exited', exitCode: 1, lastLine: 'nope', outputTail: 'smoke failed', durationMs: 100 }
      }),
      row({
        id: 'v-fail',
        step: 'run/command',
        commandJson: { run: 'deploy' },
        resultJson: {
          status: 'exited',
          exitCode: 1,
          lastLine: 'kitman-deploy: failed rollout failed',
          outputTail:
            'cloning https://alice:s3cr3t@git.example.test/deploy.git\ntoken=ghp_abcdefghijklmnop\u0000\nmigration failed\nkitman-deploy: failed rollout failed',
          durationMs: 2500,
          logFileId: 'file-deploy-log'
        }
      }),
      row({
        id: 'v-export',
        step: 'promote[prod]/run/command',
        commandJson: { run: 'deploy' },
        resultJson: {
          status: 'exited',
          exitCode: 4,
          lastLine: 'error: push rejected',
          outputTail: 'kitman-deploy: export_failed prod deployed\nerror: push rejected',
          durationMs: 3000
        }
      })
    ])

    expect(failed).toHaveLength(2)
    expect(failed[0]).toMatchObject({
      id: 'v-fail',
      step: 'run/command',
      status: 'failed',
      exitCode: 1,
      logFileId: 'file-deploy-log',
      recordedAt: at.toISOString()
    })
    expect(failed[0]?.outputTail).toContain('migration failed')
    expect(failed[0]?.outputTail).not.toContain('s3cr3t')
    expect(failed[0]?.outputTail).not.toContain('ghp_abcdefghijklmnop')
    expect(failed[0]?.outputTail).not.toContain('\u0000')
    expect(failed[1]).toMatchObject({
      id: 'v-export',
      step: 'promote[prod]/run/command',
      status: 'export_failed',
      exitCode: 4
    })
  })

  test('keeps bounded output tail from runDeploy outcomes and falls back to detail when older rows lack outputTail', () => {
    const failed = failedDeploysOf([
      row({
        id: 'd-ok',
        deployJson: { tag: 'v1.0.0' },
        resultJson: { status: 'deployed', exitCode: 0, detail: 'ok' }
      }),
      row({
        id: 'd-none',
        deployJson: { tag: 'v1.0.0' },
        resultJson: { status: 'none', detail: 'no deploy command' }
      }),
      row({
        id: 'd-tail',
        step: 'deploy',
        deployJson: { tag: 'v1.1.0' },
        resultJson: {
          status: 'failed',
          exitCode: 1,
          detail: 'rollout failed',
          outputTail: `${'x'.repeat(commandTextLimit - 'https://a:b@h.t TAIL-MARKER'.length)}https://a:b@h.t TAIL-MARKER`
        }
      }),
      row({
        id: 'd-legacy',
        step: 'deploy-old',
        deployJson: { tag: 'v1.0.1' },
        resultJson: {
          status: 'rollback_failed',
          exitCode: 3,
          detail: 'rollback exploded'
        }
      })
    ])

    expect(failed).toHaveLength(2)
    expect(failed[0]?.outputTail.length).toBe(commandTextLimit)
    expect(failed[0]?.outputTail.endsWith('TAIL-MARKER')).toBe(true)
    expect(failed[1]).toEqual({
      id: 'd-legacy',
      step: 'deploy-old',
      status: 'rollback_failed',
      exitCode: 3,
      outputTail: 'rollback exploded',
      recordedAt: at.toISOString()
    })
  })

  test('redactedDeployOutcome redacts Run Secrets, re-slices after expansion, and drops split surrogate pairs', () => {
    const replaceSecret = (value: RuntimeType.JsonValue): RuntimeType.JsonValue => {
      if (RuntimeType.isString(value)) return value.replaceAll('SEKRIT', '[REDACTED:secret]')

      if (RuntimeType.isJsonObject(value))
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaceSecret(v)]))

      return value
    }

    // SAFETY: replacing string values keeps the JSON value's shape.
    const redact: Redact = value => replaceSecret(value) as typeof value

    const withSurrogateAtCut = `${'a'.repeat(commandTextLimit - 1)}\u{1F600}SEKRIT-end`

    const outcome: DeployOutcome = {
      status: 'failed',
      exitCode: 1,
      detail: `${'d'.repeat(1199)}\u{1F600}SEKRIT`,
      outputTail: 'placeholder'
    }

    const redacted = redactedDeployOutcome(redact, { ...outcome, outputTail: withSurrogateAtCut })

    expect(redacted.detail.length).toBeLessThanOrEqual(1200)
    expect(redacted.detail).toContain('[REDACTED:secret]')
    expect(redacted.detail).not.toContain('SEKRIT')
    expect(redacted.detail).not.toMatch(/\p{Cs}/u)

    expect(redacted.outputTail?.length).toBeLessThanOrEqual(commandTextLimit)
    expect(redacted.outputTail).toContain('[REDACTED:secret]-end')
    expect(redacted.outputTail).not.toContain('SEKRIT')
    expect(redacted.outputTail).not.toMatch(/\p{Cs}/u)
  })

  test('failedDeploysOf drops a lone surrogate created by slicing at commandTextLimit', () => {
    // Place an emoji straddling index (length - commandTextLimit) after redaction leaves it untouched.
    const prefix = 'x'.repeat(2)
    const raw = `${prefix}\u{1F600}${'y'.repeat(commandTextLimit - 1)}`

    const [failed] = failedDeploysOf([
      row({
        id: 'v-surrogate',
        commandJson: { run: 'deploy' },
        resultJson: {
          status: 'exited',
          exitCode: 1,
          lastLine: 'failed',
          outputTail: raw.slice(-commandTextLimit),
          durationMs: 100
        }
      })
    ])

    expect(failed?.outputTail).not.toMatch(/\p{Cs}/u)
    expect(failed?.outputTail.length).toBeLessThanOrEqual(commandTextLimit)
  })
})

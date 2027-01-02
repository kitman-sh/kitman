import { defineCapture, type SurfaceCaptureInput, type SurfaceCaptureOutput } from '@kitman-sh/sdk/surface'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

/** The window and appearance settings a Surface variant can apply for one capture call. */
export interface AgentDesktopVariant {
  readonly width?: number
  readonly height?: number
  readonly colorScheme?: 'light' | 'dark'
}

/** Which window and optional deep-link view to capture inside the application named by `address`. */
export interface AgentDesktopLocator {
  readonly window: string
  readonly view?: string
}

const EnvelopeErrorObject = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  suggestion: Schema.optionalKey(Schema.String)
})

const Envelope = Schema.Struct({
  version: Schema.optionalKey(Schema.String),
  ok: Schema.Boolean,
  command: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, EnvelopeErrorObject])))
})

const WindowEntry = Schema.Struct({
  id: Schema.String,
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  app: Schema.optionalKey(Schema.NullOr(Schema.String))
})

const WindowsData = Schema.Struct({
  windows: Schema.Array(WindowEntry)
})

const ErrnoCode = Schema.Struct({ code: Schema.String })

const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(Envelope))

const decodeJsonObject = Schema.decodeUnknownOption(Schema.JsonObject)

const decodeWindowsData = Schema.decodeUnknownOption(WindowsData)

const decodeErrnoCode = Schema.decodeUnknownOption(ErrnoCode)

export type CommandResult =
  | { readonly kind: 'ok'; readonly data: Schema.Json | undefined }
  | { readonly kind: 'missing_tool'; readonly message: string }
  | { readonly kind: 'command_failed'; readonly message: string; readonly code?: string }

export type CommandRunner = (args: readonly string[], env: NodeJS.ProcessEnv) => Promise<CommandResult>

export interface RunCaptureOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly run?: CommandRunner
  readonly viewChangeTimeoutMs?: number
  readonly viewChangePollMs?: number
}

type Capture = SurfaceCaptureOutput<AgentDesktopVariant>['captures'][number]

type Problem = SurfaceCaptureOutput<AgentDesktopVariant>['problems'][number]

type WindowInfo = typeof WindowEntry.Type

const maxProblemMessageChars = 300

const defaultViewChangeTimeoutMs = 5_000

const defaultViewChangePollMs = 100

const unsupportedErrorCodes = new Set([
  'UNSUPPORTED',
  'NOT_SUPPORTED',
  'UNKNOWN_COMMAND',
  'UNRECOGNIZED_SUBCOMMAND',
  'INVALID_COMMAND'
])

const notFoundErrorCodes = new Set(['APP_NOT_FOUND', 'WINDOW_NOT_FOUND'])

const unsupportedMessagePattern =
  /unsupported|not\s+supported|cannot\s+set\s+(?:the\s+)?appearance|unknown\s+command|unrecognized\s+(?:command|subcommand)|no\s+such\s+command/iu

const clampMessage = (message: string): string => {
  const trimmed = message.trim()

  if (trimmed.length <= maxProblemMessageChars) return trimmed

  return `${trimmed.slice(0, maxProblemMessageChars - 3)}...`
}

const safeCaptureFilename = (targetId: string, used: Set<string>): string => {
  const direct = `${targetId}.png`

  if (/^[A-Za-z0-9._-]+$/u.test(targetId) && targetId !== '.' && targetId !== '..' && !used.has(direct)) {
    used.add(direct)

    return direct
  }

  const stem =
    targetId
      .replaceAll(/[^A-Za-z0-9._-]+/gu, '-')
      .replaceAll(/^-+|-+$/gu, '')
      .slice(0, 64) || 'target'

  const digest = createHash('sha256').update(targetId).digest('hex').slice(0, 8)
  const hashed = `${stem}-${digest}.png`
  used.add(hashed)

  return hashed
}

const sleep = (ms: number): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, ms)
  })

/** Drops ephemeral snapshot identifiers and ref prefixes and sorts object keys for stable comparison. */
export const normalizeSnapshot = (value: Schema.Json): Schema.Json => {
  if (Array.isArray(value)) return value.map(normalizeSnapshot)

  const object = decodeJsonObject(value)

  if (Option.isNone(object)) return value

  const normalized: { [key: string]: Schema.Json } = {}

  for (const key of Object.keys(object.value).toSorted()) {
    if (key === 'snapshot_id' || key === 'snapshotId') continue

    const entry = object.value[key]

    if (entry === undefined) continue

    if (key === 'ref' && Predicate.isString(entry)) {
      normalized[key] = entry.replace(/^@[^:]+:/u, '')
      continue
    }

    normalized[key] = normalizeSnapshot(entry)
  }

  return normalized
}

const snapshotFingerprint = (data: Schema.Json | undefined): string => JSON.stringify(normalizeSnapshot(data ?? null))

const isUnsupportedFailure = (result: Extract<CommandResult, { readonly kind: 'command_failed' }>): boolean =>
  (result.code !== undefined && unsupportedErrorCodes.has(result.code)) ||
  unsupportedMessagePattern.test(result.message)

const isNotFoundFailure = (result: Extract<CommandResult, { readonly kind: 'command_failed' }>): boolean =>
  result.code !== undefined && notFoundErrorCodes.has(result.code)

const missingAll = (
  targets: SurfaceCaptureInput<AgentDesktopVariant, AgentDesktopLocator>['targets'],
  variant: AgentDesktopVariant,
  cause: 'tool_failed' | 'unsupported'
): Capture[] => targets.map(({ id }) => ({ target: id, variant, status: 'missing', cause }))

const validateVariant = (
  variant: AgentDesktopVariant
): { readonly ok: true } | { readonly ok: false; readonly message: string } => {
  if (variant.colorScheme !== undefined && variant.colorScheme !== 'light' && variant.colorScheme !== 'dark')
    return { ok: false, message: `agent-desktop does not support colorScheme "${String(variant.colorScheme)}".` }

  const hasWidth = variant.width !== undefined
  const hasHeight = variant.height !== undefined

  if (hasWidth !== hasHeight)
    return { ok: false, message: 'Set both width and height together on an agent-desktop variant.' }

  if (hasWidth && hasHeight) {
    if (
      !Number.isInteger(variant.width) ||
      variant.width <= 0 ||
      !Number.isInteger(variant.height) ||
      variant.height <= 0
    )
      return { ok: false, message: 'Variant width and height must be positive integers.' }
  }

  return { ok: true }
}

const spawnAgentDesktop = (args: readonly string[], env: NodeJS.ProcessEnv): Promise<CommandResult> =>
  new Promise(resolve => {
    let settled = false
    let stdout = ''
    let stderr = ''

    const finish = (result: CommandResult) => {
      if (settled) return

      settled = true
      resolve(result)
    }

    const child = spawn('agent-desktop', args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', error => {
      if (
        Option.contains(
          Option.map(decodeErrnoCode(error), value => value.code),
          'ENOENT'
        )
      ) {
        finish({ kind: 'missing_tool', message: 'agent-desktop is not available on PATH.' })

        return
      }

      finish({ kind: 'command_failed', message: `agent-desktop failed to start: ${error.message}` })
    })
    child.on('close', exitCode => {
      const envelope = decodeEnvelope(stdout.trim())

      if (exitCode === 0 && Option.isSome(envelope) && envelope.value.ok) {
        finish({ kind: 'ok', data: envelope.value.data })

        return
      }

      const envelopeError = Option.isSome(envelope) ? envelope.value.error : undefined
      const code = Predicate.isObject(envelopeError) ? envelopeError.code : undefined

      const errorMessage = Predicate.isString(envelopeError)
        ? envelopeError
        : Predicate.isObject(envelopeError)
          ? envelopeError.message
          : undefined

      const detail = errorMessage ?? (stderr.trim() || stdout.trim() || `exited with code ${String(exitCode)}`)

      if (code === undefined) {
        finish({ kind: 'command_failed', message: clampMessage(detail) })

        return
      }

      finish({ kind: 'command_failed', message: clampMessage(detail), code })
    })
  })

const windowsOf = (data: Schema.Json | undefined): readonly WindowInfo[] => {
  const parsed = decodeWindowsData(data)

  return Option.isSome(parsed) ? parsed.value.windows : []
}

const findWindow = (
  windows: readonly WindowInfo[],
  title: string,
  cachedId: string | undefined
): WindowInfo | undefined =>
  windows.find(window => window.title === title) ??
  (cachedId === undefined ? undefined : windows.find(window => window.id === cachedId))

const toolFailedMessage = (command: string, result: Exclude<CommandResult, { readonly kind: 'ok' }>): string =>
  result.kind === 'missing_tool' ? result.message : clampMessage(`agent-desktop ${command} failed: ${result.message}`)

/** Runs one `agent-desktop` capture call. Internal options let tests inject a runner, env, or wait timings. */
export const runCapture = async (
  input: SurfaceCaptureInput<AgentDesktopVariant, AgentDesktopLocator>,
  options?: RunCaptureOptions
): Promise<SurfaceCaptureOutput<AgentDesktopVariant>> => {
  const checkedVariant = validateVariant(input.variant)

  if (!checkedVariant.ok) {
    return {
      captures: missingAll(input.targets, input.variant, 'unsupported'),
      problems: [{ kind: 'unsupported', message: checkedVariant.message }]
    }
  }

  const env = options?.env ?? process.env
  const runCommand = options?.run ?? spawnAgentDesktop
  const viewChangeTimeoutMs = options?.viewChangeTimeoutMs ?? defaultViewChangeTimeoutMs
  const viewChangePollMs = options?.viewChangePollMs ?? defaultViewChangePollMs

  await mkdir(input.outDir, { recursive: true })

  const captures: Capture[] = []
  const problems: Problem[] = []

  const failRemaining = (
    fromIndex: number,
    command: string,
    result: Exclude<CommandResult, { readonly kind: 'ok' }>
  ): SurfaceCaptureOutput<AgentDesktopVariant> => {
    for (let index = fromIndex; index < input.targets.length; index += 1) {
      const target = input.targets[index]

      if (target !== undefined)
        captures.push({ target: target.id, variant: input.variant, status: 'missing', cause: 'tool_failed' })
    }

    problems.push({ kind: 'tool_failed', message: toolFailedMessage(command, result) })

    return { captures, problems }
  }

  if (input.variant.colorScheme !== undefined) {
    const themed = await runCommand(['set-appearance', input.variant.colorScheme], env)

    if (themed.kind !== 'ok') {
      if (themed.kind === 'command_failed' && isUnsupportedFailure(themed)) {
        return {
          captures: missingAll(input.targets, input.variant, 'unsupported'),
          problems: [
            {
              kind: 'unsupported',
              message: clampMessage(
                `agent-desktop cannot set appearance to "${input.variant.colorScheme}": ${themed.message}`
              )
            }
          ]
        }
      }

      return failRemaining(0, 'set-appearance', themed)
    }
  }

  const usedFilenames = new Set<string>()
  const resolvedWindowIds = new Map<string, string>()

  for (let index = 0; index < input.targets.length; index += 1) {
    const target = input.targets[index]

    if (target === undefined) break

    const listed = await runCommand(['list-windows', '--app', input.address], env)

    if (listed.kind !== 'ok') {
      if (listed.kind === 'command_failed' && isNotFoundFailure(listed)) {
        captures.push({ target: target.id, variant: input.variant, status: 'missing', cause: 'not_found' })
        problems.push({
          target: target.id,
          kind: 'not_found',
          message: clampMessage(
            `Window "${target.locator.window}" in app "${input.address}" was not found: ${listed.message}`
          )
        })
        continue
      }

      return failRemaining(index, 'list-windows', listed)
    }

    const window = findWindow(
      windowsOf(listed.data),
      target.locator.window,
      resolvedWindowIds.get(target.locator.window)
    )

    if (window === undefined) {
      captures.push({ target: target.id, variant: input.variant, status: 'missing', cause: 'not_found' })
      problems.push({
        target: target.id,
        kind: 'not_found',
        message: clampMessage(`Window "${target.locator.window}" was not found in app "${input.address}".`)
      })
      continue
    }

    resolvedWindowIds.set(target.locator.window, window.id)

    if (target.locator.view !== undefined && target.locator.view !== '') {
      const initialTitle = window.title ?? target.locator.window
      const before = await runCommand(['snapshot', '--window-id', window.id], env)

      if (before.kind !== 'ok') return failRemaining(index, 'snapshot', before)

      const initialFingerprint = snapshotFingerprint(before.data)
      const opened = await runCommand(['open-url', target.locator.view], env)

      if (opened.kind !== 'ok') return failRemaining(index, 'open-url', opened)

      const deadline = Date.now() + viewChangeTimeoutMs
      let changed = false

      while (true) {
        const refreshed = await runCommand(['list-windows', '--app', input.address], env)

        if (refreshed.kind === 'missing_tool') return failRemaining(index, 'list-windows', refreshed)

        if (refreshed.kind === 'ok') {
          const current = windowsOf(refreshed.data).find(entry => entry.id === window.id)

          if (current !== undefined && (current.title ?? '') !== initialTitle) {
            changed = true
            break
          }
        }

        const after = await runCommand(['snapshot', '--window-id', window.id], env)

        if (after.kind === 'missing_tool') return failRemaining(index, 'snapshot', after)

        if (after.kind === 'ok' && snapshotFingerprint(after.data) !== initialFingerprint) {
          changed = true
          break
        }

        const remaining = deadline - Date.now()

        if (remaining <= 0) break

        await sleep(Math.min(viewChangePollMs, remaining))
      }

      if (!changed) {
        captures.push({ target: target.id, variant: input.variant, status: 'missing', cause: 'not_found' })
        problems.push({
          target: target.id,
          kind: 'not_found',
          message: clampMessage(
            `View "${target.locator.view}" did not change window "${target.locator.window}" before timing out.`
          )
        })
        continue
      }
    }

    if (input.variant.width !== undefined && input.variant.height !== undefined) {
      const resized = await runCommand(
        [
          'resize-window',
          '--window-id',
          window.id,
          '--width',
          String(input.variant.width),
          '--height',
          String(input.variant.height)
        ],
        env
      )

      if (resized.kind === 'missing_tool') return failRemaining(index, 'resize-window', resized)

      if (resized.kind === 'command_failed') {
        problems.push({
          target: target.id,
          kind: isUnsupportedFailure(resized) ? 'unsupported' : 'tool_failed',
          message: clampMessage(
            `Window "${target.locator.window}" could not be resized to ${String(input.variant.width)}x${String(input.variant.height)}: ${resized.message}`
          )
        })
      }
    }

    const filename = safeCaptureFilename(target.id, usedFilenames)

    const shot = await runCommand(
      ['screenshot', '--window-id', window.id, '--output', join(input.outDir, filename)],
      env
    )

    if (shot.kind !== 'ok') return failRemaining(index, 'screenshot', shot)

    captures.push({
      target: target.id,
      variant: input.variant,
      status: 'captured',
      file: filename,
      mediaType: 'image/png'
    })
  }

  return { captures, problems }
}

export default defineCapture<AgentDesktopVariant, AgentDesktopLocator>(input => runCapture(input))

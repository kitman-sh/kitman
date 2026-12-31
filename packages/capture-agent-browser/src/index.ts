import { defineCapture, type SurfaceCaptureInput, type SurfaceCaptureOutput } from '@kitman-sh/sdk/surface'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** The browser settings a Surface variant can apply for one capture call. */
export interface AgentBrowserVariant {
  readonly width?: number
  readonly height?: number
  readonly colorScheme?: 'light' | 'dark'
}

/** Where a target lives on the Surface and what must appear before taking its screenshot. */
export interface AgentBrowserLocator {
  readonly path: string
  readonly waitFor?: string
}

export const agentBrowserStateFile = 'agent-browser-state.json'

const strippedEnvironmentKeys = new Set([
  'AGENT_BROWSER_SESSION',
  'AGENT_BROWSER_PROFILE',
  'AGENT_BROWSER_RESTORE',
  'AGENT_BROWSER_RESTORE_SAVE',
  'AGENT_BROWSER_AUTO_CONNECT',
  'AGENT_BROWSER_CDP',
  'AGENT_BROWSER_STATE',
  'AGENT_BROWSER_NAMESPACE'
])

const htmlTags = new Set([
  'a',
  'article',
  'aside',
  'body',
  'button',
  'canvas',
  'dialog',
  'div',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'img',
  'input',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'section',
  'select',
  'span',
  'svg',
  'table',
  'textarea',
  'ul'
])

const Envelope = Schema.Struct({
  success: Schema.Boolean,
  data: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(Schema.NullOr(Schema.String))
})

const DocumentRequests = Schema.Struct({
  requests: Schema.Array(
    Schema.Struct({
      url: Schema.optionalKey(Schema.String),
      status: Schema.optionalKey(Schema.Finite),
      resourceType: Schema.optionalKey(Schema.String)
    })
  )
})

const ConsoleMessages = Schema.Struct({
  messages: Schema.Array(
    Schema.Struct({
      type: Schema.optionalKey(Schema.String),
      text: Schema.optionalKey(Schema.String)
    })
  )
})

const PageErrors = Schema.Struct({
  errors: Schema.Array(
    Schema.Struct({
      text: Schema.optionalKey(Schema.String)
    })
  )
})

const ErrnoCode = Schema.Struct({ code: Schema.String })

const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(Envelope))

const decodeDocumentRequests = Schema.decodeUnknownOption(DocumentRequests)

const decodeConsoleMessages = Schema.decodeUnknownOption(ConsoleMessages)

const decodePageErrors = Schema.decodeUnknownOption(PageErrors)

const decodeErrnoCode = Schema.decodeUnknownOption(ErrnoCode)

export type CommandResult =
  | { readonly kind: 'ok'; readonly data: Schema.Json | undefined }
  | { readonly kind: 'missing_tool'; readonly message: string }
  | { readonly kind: 'command_failed'; readonly message: string }

export type CommandRunner = (session: string, args: readonly string[], env: NodeJS.ProcessEnv) => Promise<CommandResult>

type Capture = SurfaceCaptureOutput<AgentBrowserVariant>['captures'][number]

type Problem = SurfaceCaptureOutput<AgentBrowserVariant>['problems'][number]

const maxProblemMessageChars = 300

const clampMessage = (message: string): string => {
  const trimmed = message.trim()

  if (trimmed.length <= maxProblemMessageChars) return trimmed

  return `${trimmed.slice(0, maxProblemMessageChars - 3)}...`
}

const makeSessionId = (): string => `kitman-capture-${randomBytes(12).toString('hex')}`

const isolatedEnvironment = (base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(base).filter(([key]) => !strippedEnvironmentKeys.has(key)))

/** Joins the Surface address and a target path without dropping a base subpath or changing the origin. */
export const joinTargetUrl = (address: string, targetPath: string): string => {
  if (targetPath === '') return address

  if (targetPath.startsWith('?') || targetPath.startsWith('#')) return `${address}${targetPath}`

  const base = address.endsWith('/') ? address.slice(0, -1) : address
  const suffix = targetPath.startsWith('/') ? targetPath : `/${targetPath}`

  return `${base}${suffix}`
}

/** Converts `waitFor` into `agent-browser wait` arguments for either a selector or visible text. */
export const waitArguments = (waitFor: string): readonly string[] => {
  if (waitFor.startsWith('text=')) return ['wait', '--text', waitFor.slice(5)]

  if (waitFor.startsWith('css=')) return ['wait', waitFor.slice(4)]

  if (/^[.#@:[]/u.test(waitFor) || /[>~+=[\]*]/u.test(waitFor)) return ['wait', waitFor]

  if (!/\s/u.test(waitFor) && (htmlTags.has(waitFor) || /^[a-z][a-z0-9-]*[.#][A-Za-z0-9_-]+$/u.test(waitFor)))
    return ['wait', waitFor]

  return ['wait', '--text', waitFor]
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

const fileExists = async (file: string): Promise<boolean> => {
  try {
    return (await stat(file)).isFile()
  } catch (error) {
    const code = Option.map(decodeErrnoCode(error), value => value.code)

    if (Option.contains(code, 'ENOENT')) return false

    throw error
  }
}

const isWaitNotFoundError = (message: string): boolean =>
  /timed?\s*out|timeout|not\s+found|never\s+appeared/iu.test(message)

const missingAll = (
  targets: SurfaceCaptureInput<AgentBrowserVariant, AgentBrowserLocator>['targets'],
  variant: AgentBrowserVariant,
  cause: 'tool_failed' | 'unsupported'
): Capture[] => targets.map(({ id }) => ({ target: id, variant, status: 'missing', cause }))

const validateVariant = (
  variant: AgentBrowserVariant
): { readonly ok: true; readonly colorScheme: 'light' | 'dark' } | { readonly ok: false; readonly message: string } => {
  const colorScheme = variant.colorScheme ?? 'light'

  if (colorScheme !== 'light' && colorScheme !== 'dark')
    return { ok: false, message: `agent-browser does not support colorScheme "${String(colorScheme)}".` }

  const hasWidth = variant.width !== undefined
  const hasHeight = variant.height !== undefined

  if (hasWidth !== hasHeight)
    return { ok: false, message: 'Set both width and height together on an agent-browser variant.' }

  if (hasWidth && hasHeight) {
    if (
      !Number.isInteger(variant.width) ||
      variant.width <= 0 ||
      !Number.isInteger(variant.height) ||
      variant.height <= 0
    )
      return { ok: false, message: 'Variant width and height must be positive integers.' }
  }

  return { ok: true, colorScheme }
}

const activeSessions = new Map<string, () => Promise<void>>()

let signalHandlersInstalled = false

let exitingForSignal = false

const handleSignal = (signal: NodeJS.Signals) => {
  if (exitingForSignal) return

  exitingForSignal = true
  const closers = [...activeSessions.values()]

  void Promise.allSettled(closers.map(close => close())).finally(() => {
    detachSignalHandlers()
    process.exit(signal === 'SIGTERM' ? 143 : 130)
  })
}

const attachSignalHandlers = () => {
  if (signalHandlersInstalled) return

  signalHandlersInstalled = true
  process.on('SIGTERM', handleSignal)
  process.on('SIGINT', handleSignal)
}

const detachSignalHandlers = () => {
  if (!signalHandlersInstalled) return

  signalHandlersInstalled = false
  process.off('SIGTERM', handleSignal)
  process.off('SIGINT', handleSignal)
}

const registerActiveSession = (session: string, close: () => Promise<void>) => {
  activeSessions.set(session, close)
  attachSignalHandlers()

  return () => {
    activeSessions.delete(session)

    if (activeSessions.size === 0 && !exitingForSignal) detachSignalHandlers()
  }
}

const spawnAgentBrowser = (
  session: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  activeChildren: Set<ChildProcess>
): Promise<CommandResult> =>
  new Promise(resolve => {
    let settled = false
    let stdout = ''
    let stderr = ''

    const finish = (result: CommandResult) => {
      if (settled) return

      settled = true
      resolve(result)
    }

    const child = spawn('agent-browser', ['--session', session, '--json', ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    activeChildren.add(child)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', error => {
      activeChildren.delete(child)

      if (
        Option.contains(
          Option.map(decodeErrnoCode(error), value => value.code),
          'ENOENT'
        )
      ) {
        finish({ kind: 'missing_tool', message: 'agent-browser is not available on PATH.' })

        return
      }

      finish({ kind: 'command_failed', message: `agent-browser failed to start: ${error.message}` })
    })
    child.on('close', exitCode => {
      activeChildren.delete(child)
      const envelope = decodeEnvelope(stdout.trim())

      if (exitCode === 0 && Option.isSome(envelope) && envelope.value.success) {
        finish({ kind: 'ok', data: envelope.value.data })

        return
      }

      const envelopeError = Option.isSome(envelope) ? envelope.value.error : undefined
      const detail = envelopeError ?? (stderr.trim() || stdout.trim() || `exited with code ${String(exitCode)}`)
      finish({ kind: 'command_failed', message: clampMessage(detail) })
    })
  })

const documentStatusOf = (data: Schema.Json | undefined): number | undefined => {
  const parsed = decodeDocumentRequests(data)

  if (Option.isNone(parsed)) return undefined

  for (let index = parsed.value.requests.length - 1; index >= 0; index -= 1) {
    const request = parsed.value.requests[index]

    if (request !== undefined && request.status !== undefined) return request.status
  }

  return undefined
}

const pageErrorsOf = (
  targetId: string,
  consoleData: Schema.Json | undefined,
  errorsData: Schema.Json | undefined
): Problem[] => {
  const problems: Problem[] = []
  const consoleParsed = decodeConsoleMessages(consoleData)

  if (Option.isSome(consoleParsed)) {
    for (const message of consoleParsed.value.messages) {
      if (message.type === 'error') {
        const text = message.text?.trim() || 'Console error'
        problems.push({
          target: targetId,
          kind: 'page_error',
          message: clampMessage(`Console error on ${targetId}: ${text}`)
        })
      }
    }
  }

  const errorsParsed = decodePageErrors(errorsData)

  if (Option.isSome(errorsParsed)) {
    for (const error of errorsParsed.value.errors) {
      const text = error.text?.trim() || 'Uncaught page error'
      problems.push({
        target: targetId,
        kind: 'page_error',
        message: clampMessage(`Page error on ${targetId}: ${text}`)
      })
    }
  }

  return problems
}

const toolFailedMessage = (command: string, result: Exclude<CommandResult, { readonly kind: 'ok' }>): string =>
  result.kind === 'missing_tool' ? result.message : clampMessage(`agent-browser ${command} failed: ${result.message}`)

/** Runs one isolated `agent-browser` capture session. Internal options let tests inject a runner or session id. */
export const runCapture = async (
  input: SurfaceCaptureInput<AgentBrowserVariant, AgentBrowserLocator>,
  options?: {
    readonly session?: string
    readonly env?: NodeJS.ProcessEnv
    readonly run?: CommandRunner
  }
): Promise<SurfaceCaptureOutput<AgentBrowserVariant>> => {
  const checkedVariant = validateVariant(input.variant)

  if (!checkedVariant.ok) {
    return {
      captures: missingAll(input.targets, input.variant, 'unsupported'),
      problems: [{ kind: 'unsupported', message: checkedVariant.message }]
    }
  }

  const session = options?.session ?? makeSessionId()
  const env = isolatedEnvironment(options?.env ?? process.env)
  const activeChildren = new Set<ChildProcess>()
  const runCommand = options?.run ?? ((name, args, childEnv) => spawnAgentBrowser(name, args, childEnv, activeChildren))

  let sessionStarted = false
  let closePromise: Promise<void> | undefined
  let interrupted = false

  const closeSession = (): Promise<void> => {
    if (!sessionStarted) return Promise.resolve()

    if (closePromise !== undefined) return closePromise

    closePromise = (async () => {
      for (const child of activeChildren) child.kill('SIGTERM')

      try {
        await runCommand(session, ['close'], env)
      } catch {
        // Closing runs on exit paths where agent-browser may already be gone.
      }
    })()

    return closePromise
  }

  const unregisterSignal = registerActiveSession(session, () => {
    interrupted = true

    return closeSession()
  })

  try {
    await mkdir(input.outDir, { recursive: true })
    sessionStarted = true

    const failRemaining = (
      fromIndex: number,
      captures: Capture[],
      problems: Problem[],
      command: string,
      result: Exclude<CommandResult, { readonly kind: 'ok' }>
    ): SurfaceCaptureOutput<AgentBrowserVariant> => {
      for (let index = fromIndex; index < input.targets.length; index += 1) {
        const target = input.targets[index]

        if (target !== undefined)
          captures.push({ target: target.id, variant: input.variant, status: 'missing', cause: 'tool_failed' })
      }

      problems.push({ kind: 'tool_failed', message: toolFailedMessage(command, result) })

      return { captures, problems }
    }

    const captures: Capture[] = []
    const problems: Problem[] = []

    const opened = await runCommand(session, ['open'], env)

    if (opened.kind !== 'ok') {
      if (opened.kind === 'missing_tool') sessionStarted = false

      return failRemaining(0, captures, problems, 'open', opened)
    }

    if (interrupted) return { captures: missingAll(input.targets, input.variant, 'tool_failed'), problems }

    if (input.variant.width !== undefined && input.variant.height !== undefined) {
      const resized = await runCommand(
        session,
        ['set', 'viewport', String(input.variant.width), String(input.variant.height)],
        env
      )

      if (resized.kind !== 'ok') return failRemaining(0, captures, problems, 'set viewport', resized)
    }

    const themed = await runCommand(session, ['set', 'media', checkedVariant.colorScheme], env)

    if (themed.kind !== 'ok') return failRemaining(0, captures, problems, 'set media', themed)

    const stateFile = join(input.stateDir, agentBrowserStateFile)

    if (await fileExists(stateFile)) {
      const loaded = await runCommand(session, ['state', 'load', stateFile], env)

      if (loaded.kind !== 'ok') return failRemaining(0, captures, problems, 'state load', loaded)
    }

    const usedFilenames = new Set<string>()

    for (let index = 0; index < input.targets.length; index += 1) {
      const target = input.targets[index]

      if (target === undefined || interrupted) break

      const url = joinTargetUrl(input.address, target.locator.path)

      const clearedConsole = await runCommand(session, ['console', '--clear'], env)

      if (clearedConsole.kind !== 'ok')
        return failRemaining(index, captures, problems, 'console --clear', clearedConsole)

      const clearedErrors = await runCommand(session, ['errors', '--clear'], env)

      if (clearedErrors.kind !== 'ok') return failRemaining(index, captures, problems, 'errors --clear', clearedErrors)

      const clearedRequests = await runCommand(session, ['network', 'requests', '--clear'], env)

      if (clearedRequests.kind !== 'ok')
        return failRemaining(index, captures, problems, 'network requests --clear', clearedRequests)

      const navigated = await runCommand(session, ['open', url], env)

      if (navigated.kind !== 'ok') return failRemaining(index, captures, problems, 'open', navigated)

      const requests = await runCommand(session, ['network', 'requests', '--type', 'document'], env)

      if (requests.kind !== 'ok') return failRemaining(index, captures, problems, 'network requests', requests)

      if (documentStatusOf(requests.data) === 404) {
        captures.push({ target: target.id, variant: input.variant, status: 'missing', cause: 'not_found' })
        problems.push({
          target: target.id,
          kind: 'not_found',
          message: clampMessage(`${target.id} returned 404 at ${url}.`)
        })
        continue
      }

      if (target.locator.waitFor !== undefined && target.locator.waitFor !== '') {
        const waited = await runCommand(session, waitArguments(target.locator.waitFor), env)

        if (waited.kind !== 'ok') {
          if (waited.kind === 'command_failed' && isWaitNotFoundError(waited.message)) {
            captures.push({ target: target.id, variant: input.variant, status: 'missing', cause: 'not_found' })
            problems.push({
              target: target.id,
              kind: 'not_found',
              message: clampMessage(`${target.id} did not show "${target.locator.waitFor}": ${waited.message}`)
            })
            continue
          }

          return failRemaining(index, captures, problems, 'wait', waited)
        }
      }

      const filename = safeCaptureFilename(target.id, usedFilenames)
      const shot = await runCommand(session, ['screenshot', '--full', join(input.outDir, filename)], env)

      if (shot.kind !== 'ok') return failRemaining(index, captures, problems, 'screenshot', shot)

      const consoleLog = await runCommand(session, ['console'], env)

      if (consoleLog.kind !== 'ok') return failRemaining(index, captures, problems, 'console', consoleLog)

      const errorsLog = await runCommand(session, ['errors'], env)

      if (errorsLog.kind !== 'ok') return failRemaining(index, captures, problems, 'errors', errorsLog)

      problems.push(...pageErrorsOf(target.id, consoleLog.data, errorsLog.data))
      captures.push({
        target: target.id,
        variant: input.variant,
        status: 'captured',
        file: filename,
        mediaType: 'image/png'
      })
    }

    return { captures, problems }
  } finally {
    await closeSession()
    unregisterSignal()
  }
}

export default defineCapture<AgentBrowserVariant, AgentBrowserLocator>(input => runCapture(input))

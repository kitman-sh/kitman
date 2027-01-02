import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { afterEach, describe, expect, it } from 'vitest'
import captureHook, { agentBrowserStateFile, joinTargetUrl, runCapture, waitArguments } from './index'

const tempDirs: string[] = []

const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)

  return dir
}

const RecordedCall = Schema.Struct({
  args: Schema.Array(Schema.String),
  envSession: Schema.NullOr(Schema.String),
  envProfile: Schema.NullOr(Schema.String)
})

type RecordedCall = typeof RecordedCall.Type

const decodeRecordedCall = Schema.decodeUnknownSync(Schema.fromJsonString(RecordedCall))

const readCalls = (logFile: string): RecordedCall[] =>
  existsSync(logFile)
    ? readFileSync(logFile, 'utf8')
        .split('\n')
        .filter(line => line.trim() !== '')
        .map(line => decodeRecordedCall(line))
    : []

const sessionOf = (args: readonly string[]): string => {
  const index = args.indexOf('--session')

  return index === -1 ? '' : (args[index + 1] ?? '')
}

const commandOf = (args: readonly string[]): string[] => {
  const jsonIndex = args.indexOf('--json')

  return jsonIndex === -1 ? [...args] : args.slice(jsonIndex + 1)
}

/** Writes a fake `agent-browser` executable on PATH that logs calls and answers per `FAKE_BEHAVIOR`. */
const installFakeAgentBrowser = (binDir: string) => {
  mkdirSync(binDir, { recursive: true })
  const scriptPath = join(binDir, 'agent-browser')

  const script = `#!/usr/bin/env bun
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const args = process.argv.slice(2)
const logFile = process.env.FAKE_LOG_FILE ?? ''
const sessionIdx = args.indexOf('--session')
const session = sessionIdx === -1 ? '' : (args[sessionIdx + 1] ?? '')
const jsonIdx = args.indexOf('--json')
const cmd = jsonIdx === -1 ? args : args.slice(jsonIdx + 1)
const behavior = process.env.FAKE_BEHAVIOR ? JSON.parse(process.env.FAKE_BEHAVIOR) : {}

if (logFile) {
  appendFileSync(
    logFile,
    JSON.stringify({
      args,
      envSession: process.env.AGENT_BROWSER_SESSION ?? null,
      envProfile: process.env.AGENT_BROWSER_PROFILE ?? null
    }) + '\\n'
  )
}

const stateFile = process.env.FAKE_STATE_FILE ?? ''
const activeUrlFile = logFile ? logFile + '.' + session + '.url' : ''

const respond = (payload, exitCode = 0) => {
  process.stdout.write(JSON.stringify(payload) + '\\n')
  process.exit(exitCode)
}

if (cmd[0] === 'open' && cmd[1]) {
  if (behavior.failOpenUrl === cmd[1]) {
    respond({ success: false, data: null, error: 'browser crashed opening page' }, 1)
  }
  if (activeUrlFile) writeFileSync(activeUrlFile, cmd[1])
  if (behavior.sleepOnOpenMs) {
    await Bun.sleep(behavior.sleepOnOpenMs)
  }
  respond({ success: true, data: { url: cmd[1] } })
}

if (cmd[0] === 'open') {
  if (behavior.sleepOnLaunchMs) {
    await Bun.sleep(behavior.sleepOnLaunchMs)
  }
  if (behavior.failLaunch) {
    respond({ success: false, data: null, error: 'failed to launch browser' }, 1)
  }
  respond({ success: true, data: { launched: true } })
}

if (cmd[0] === 'set' || cmd[0] === 'state' || cmd[0] === 'close') {
  if (cmd[0] === 'close' && behavior.closeLogFile) {
    appendFileSync(behavior.closeLogFile, session + '\\n')
  }
  if (cmd[0] === 'state' && cmd[1] === 'load' && stateFile) {
    appendFileSync(stateFile, session + ':' + cmd[2] + '\\n')
  }
  respond({ success: true, data: {} })
}

if (cmd[0] === 'network' && cmd[1] === 'requests' && cmd.includes('--type')) {
  const url = activeUrlFile ? await Bun.file(activeUrlFile).text().catch(() => '') : ''
  const status = behavior.statuses?.[url] ?? 200
  respond({
    success: true,
    data: { requests: [{ url, status, resourceType: 'Document' }] }
  })
}

if (cmd[0] === 'wait') {
  if (behavior.waitTimeoutFor && cmd.includes(behavior.waitTimeoutFor)) {
    respond({ success: false, data: null, error: 'Wait timed out after 30000ms' }, 1)
  }
  respond({ success: true, data: { waited: true } })
}

if (cmd[0] === 'screenshot') {
  const outPath = cmd[cmd.length - 1]
  if (behavior.failScreenshot) {
    respond({ success: false, data: null, error: 'screenshot failed' }, 1)
  }
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, 'fake-png-bytes')
  respond({ success: true, data: { path: outPath } })
}

if (cmd[0] === 'console' && !cmd.includes('--clear')) {
  const url = activeUrlFile ? await Bun.file(activeUrlFile).text().catch(() => '') : ''
  const messages = behavior.consoleByUrl?.[url] ?? []
  respond({ success: true, data: { messages } })
}

if (cmd[0] === 'errors' && !cmd.includes('--clear')) {
  const url = activeUrlFile ? await Bun.file(activeUrlFile).text().catch(() => '') : ''
  const errors = behavior.errorsByUrl?.[url] ?? []
  respond({ success: true, data: { errors } })
}

respond({ success: true, data: {} })
`

  writeFileSync(scriptPath, script)
  chmodSync(scriptPath, 0o755)
}

const withPathEnv = (binDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...process.env,
  PATH: `${binDir}:${process.env.PATH ?? ''}`,
  ...extra
})

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()

    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('helpers', () => {
  it('joins addresses and paths without losing base subpaths', () => {
    expect(joinTargetUrl('http://127.0.0.1:3000', '/tasks')).toBe('http://127.0.0.1:3000/tasks')
    expect(joinTargetUrl('http://127.0.0.1:3000/', '/tasks')).toBe('http://127.0.0.1:3000/tasks')
    expect(joinTargetUrl('http://127.0.0.1:3000/app', '/tasks')).toBe('http://127.0.0.1:3000/app/tasks')
    expect(joinTargetUrl('http://127.0.0.1:3000/app/', 'settings')).toBe('http://127.0.0.1:3000/app/settings')
    expect(joinTargetUrl('http://127.0.0.1:3000', '?tab=open')).toBe('http://127.0.0.1:3000?tab=open')
    expect(joinTargetUrl('http://127.0.0.1:3000', '')).toBe('http://127.0.0.1:3000')
  })

  it('distinguishes selectors and visible text in waitFor', () => {
    expect(waitArguments('#app')).toEqual(['wait', '#app'])
    expect(waitArguments('[data-testid="inbox"]')).toEqual(['wait', '[data-testid="inbox"]'])
    expect(waitArguments('main')).toEqual(['wait', 'main'])
    expect(waitArguments('Welcome back')).toEqual(['wait', '--text', 'Welcome back'])
    expect(waitArguments('text=Settings')).toEqual(['wait', '--text', 'Settings'])
    expect(waitArguments('css=body > div')).toEqual(['wait', 'body > div'])
  })
})

describe('@kitman-sh/capture-agent-browser', () => {
  it('captures a target in a unique session with viewport, default light theme, state file, screenshot, and close', async () => {
    const root = makeTempDir('ab-ac1-')
    const binDir = join(root, 'bin')
    const stateDir = join(root, 'state')
    const outDir = join(root, 'out')
    const logFile = join(root, 'calls.jsonl')

    installFakeAgentBrowser(binDir)
    mkdirSync(stateDir, { recursive: true })
    const stateFile = join(stateDir, agentBrowserStateFile)
    writeFileSync(stateFile, JSON.stringify({ cookies: [], origins: [] }))

    const result = await runCapture(
      {
        address: 'http://127.0.0.1:4123',
        stateDir,
        outDir,
        targets: [{ id: 'home', locator: { path: '/dashboard', waitFor: '#ready' } }],
        variant: { width: 1280, height: 720 }
      },
      {
        env: withPathEnv(binDir, {
          FAKE_LOG_FILE: logFile,
          AGENT_BROWSER_SESSION: 'leaked-default',
          AGENT_BROWSER_PROFILE: '/tmp/leaked-profile'
        })
      }
    )

    expect(result.problems).toEqual([])
    expect(result.captures).toEqual([
      {
        target: 'home',
        variant: { width: 1280, height: 720 },
        status: 'captured',
        file: 'home.png',
        mediaType: 'image/png'
      }
    ])
    expect(existsSync(join(outDir, 'home.png'))).toBe(true)

    const calls = readCalls(logFile)
    const sessions = new Set(calls.map(call => sessionOf(call.args)))

    expect(sessions.size).toBe(1)
    const [session = ''] = [...sessions]
    expect(session).toMatch(/^kitman-capture-[0-9a-f]{24}$/u)
    expect(session).not.toBe('default')

    for (const call of calls) {
      expect(call.args).not.toContain('--profile')
      expect(call.envSession).toBeNull()
      expect(call.envProfile).toBeNull()
    }

    const commands = calls.map(call => commandOf(call.args))
    expect(commands).toContainEqual(['open'])
    expect(commands).toContainEqual(['set', 'viewport', '1280', '720'])
    expect(commands).toContainEqual(['set', 'media', 'light'])
    expect(commands).toContainEqual(['state', 'load', stateFile])
    expect(commands).toContainEqual(['open', 'http://127.0.0.1:4123/dashboard'])
    expect(commands).toContainEqual(['wait', '#ready'])
    expect(commands).toContainEqual(['screenshot', '--full', join(outDir, 'home.png')])
    expect(commands[commands.length - 1]).toEqual(['close'])
  })

  it('isolates concurrent captures with different sessions, state files, and color schemes', async () => {
    const root = makeTempDir('ab-ac2-')
    const binDir = join(root, 'bin')
    const stateA = join(root, 'state-a')
    const stateB = join(root, 'state-b')
    const outA = join(root, 'out-a')
    const outB = join(root, 'out-b')
    const logFile = join(root, 'calls.jsonl')

    mkdirSync(stateA, { recursive: true })
    mkdirSync(stateB, { recursive: true })
    const fileA = join(stateA, agentBrowserStateFile)
    const fileB = join(stateB, agentBrowserStateFile)
    writeFileSync(fileA, JSON.stringify({ cookies: [{ name: 'a' }] }))
    writeFileSync(fileB, JSON.stringify({ cookies: [{ name: 'b' }] }))

    installFakeAgentBrowser(binDir)
    const env = withPathEnv(binDir, { FAKE_LOG_FILE: logFile })

    const [resA, resB] = await Promise.all([
      runCapture(
        {
          address: 'http://127.0.0.1:5001',
          stateDir: stateA,
          outDir: outA,
          targets: [{ id: 'inbox', locator: { path: '/inbox' } }],
          variant: { width: 1440, height: 900, colorScheme: 'dark' }
        },
        { env }
      ),
      runCapture(
        {
          address: 'http://127.0.0.1:5002',
          stateDir: stateB,
          outDir: outB,
          targets: [{ id: 'inbox', locator: { path: '/inbox' } }],
          variant: { width: 390, height: 844 }
        },
        { env }
      )
    ])

    expect(resA.captures[0]?.status).toBe('captured')
    expect(resB.captures[0]?.status).toBe('captured')

    const calls = readCalls(logFile)
    const sessions = [...new Set(calls.map(call => sessionOf(call.args)))]
    expect(sessions.length).toBe(2)

    const bySession = sessions.map(session => ({
      session,
      commands: calls.filter(call => sessionOf(call.args) === session).map(call => commandOf(call.args))
    }))

    const runA = bySession.find(entry =>
      entry.commands.some(cmd => cmd[0] === 'open' && cmd[1] === 'http://127.0.0.1:5001/inbox')
    )

    const runB = bySession.find(entry =>
      entry.commands.some(cmd => cmd[0] === 'open' && cmd[1] === 'http://127.0.0.1:5002/inbox')
    )

    expect(runA).toBeDefined()
    expect(runB).toBeDefined()
    expect(runA?.session).not.toBe(runB?.session)

    expect(runA?.commands).toContainEqual(['set', 'media', 'dark'])
    expect(runA?.commands).toContainEqual(['state', 'load', fileA])
    expect(runA?.commands).not.toContainEqual(['state', 'load', fileB])
    expect(runA?.commands.at(-1)).toEqual(['close'])

    expect(runB?.commands).toContainEqual(['set', 'media', 'light'])
    expect(runB?.commands).toContainEqual(['state', 'load', fileB])
    expect(runB?.commands).not.toContainEqual(['state', 'load', fileA])
    expect(runB?.commands.at(-1)).toEqual(['close'])
  })

  it('closes the session after a failing target and after a thrown error', async () => {
    const root = makeTempDir('ab-ac3-')
    const binDir = join(root, 'bin')
    const logFile = join(root, 'calls.jsonl')

    installFakeAgentBrowser(binDir)

    const failedTarget = await runCapture(
      {
        address: 'http://127.0.0.1:6001',
        stateDir: join(root, 'empty-state'),
        outDir: join(root, 'out-fail'),
        targets: [
          { id: 'broken', locator: { path: '/broken' } },
          { id: 'after', locator: { path: '/after' } }
        ],
        variant: {}
      },
      {
        env: withPathEnv(binDir, {
          FAKE_LOG_FILE: logFile,
          FAKE_BEHAVIOR: JSON.stringify({ failOpenUrl: 'http://127.0.0.1:6001/broken' })
        })
      }
    )

    expect(failedTarget.captures).toEqual([
      { target: 'broken', variant: {}, status: 'missing', cause: 'tool_failed' },
      { target: 'after', variant: {}, status: 'missing', cause: 'tool_failed' }
    ])
    expect(failedTarget.problems).toHaveLength(1)
    expect(failedTarget.problems[0]?.kind).toBe('tool_failed')
    expect(failedTarget.problems[0]?.message).toContain('agent-browser')
    const failCalls = readCalls(logFile)
    expect(commandOf(failCalls.at(-1)?.args ?? [])).toEqual(['close'])

    const recorded: string[][] = []
    await expect(
      runCapture(
        {
          address: 'http://127.0.0.1:6002',
          stateDir: join(root, 'empty-state'),
          outDir: join(root, 'out-throw'),
          targets: [{ id: 'boom', locator: { path: '/' } }],
          variant: {}
        },
        {
          session: 'throw-session',
          run: async (_session, args) => {
            recorded.push([...args])

            if (args[0] === 'open' && args[1] !== undefined) throw new Error('unexpected crash')

            return { kind: 'ok', data: undefined }
          }
        }
      )
    ).rejects.toThrow('unexpected crash')

    expect(recorded.at(-1)).toEqual(['close'])
  })

  it('closes the session on SIGTERM before exiting', async () => {
    const root = makeTempDir('ab-sigterm-')
    const binDir = join(root, 'bin')
    const logFile = join(root, 'calls.jsonl')
    const closeLogFile = join(root, 'closes.txt')
    const readyFile = join(root, 'ready')

    installFakeAgentBrowser(binDir)
    const hookModule = join(import.meta.dirname, 'index.ts')

    const child = spawn(
      process.execPath,
      [
        '-e',
        `import { writeFileSync } from 'node:fs'
import hook from ${JSON.stringify(hookModule)}
writeFileSync(${JSON.stringify(readyFile)}, 'ready')
await hook.run({
  address: 'http://127.0.0.1:7001',
  stateDir: ${JSON.stringify(join(root, 'state'))},
  outDir: ${JSON.stringify(join(root, 'out'))},
  targets: [{ id: 'slow', locator: { path: '/slow' } }],
  variant: {}
})`
      ],
      {
        env: withPathEnv(binDir, {
          FAKE_LOG_FILE: logFile,
          FAKE_BEHAVIOR: JSON.stringify({ sleepOnOpenMs: 10_000, closeLogFile })
        }),
        stdio: 'ignore'
      }
    )

    const waitForCalls = async (predicate: () => boolean) => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (predicate()) return

        await Bun.sleep(25)
      }

      throw new Error('Timed out waiting for fake agent-browser call')
    }

    await waitForCalls(() =>
      readCalls(logFile).some(call => commandOf(call.args)[0] === 'open' && commandOf(call.args)[1] !== undefined)
    )

    child.kill('SIGTERM')

    const exitCode = await new Promise<number | null>(resolve => {
      child.once('close', code => resolve(code))
    })

    expect(exitCode).toBe(143)
    expect(existsSync(closeLogFile)).toBe(true)

    const closedSessions = readFileSync(closeLogFile, 'utf8')
      .split('\n')
      .filter(line => line.trim() !== '')

    const openedSession = sessionOf(readCalls(logFile)[0]?.args ?? [])
    expect(closedSessions).toContain(openedSession)
  })

  it('reports 404 targets, wait timeouts, console errors, page errors, and missing agent-browser', async () => {
    const root = makeTempDir('ab-ac4-')
    const binDir = join(root, 'bin')
    const logFile = join(root, 'calls.jsonl')

    installFakeAgentBrowser(binDir)

    const mixed = await runCapture(
      {
        address: 'http://127.0.0.1:8001',
        stateDir: join(root, 'no-state'),
        outDir: join(root, 'out'),
        targets: [
          { id: 'gone', locator: { path: '/missing' } },
          { id: 'timeout', locator: { path: '/slow', waitFor: 'Never appears' } },
          { id: 'noisy', locator: { path: '/noisy' } }
        ],
        variant: {}
      },
      {
        env: withPathEnv(binDir, {
          FAKE_LOG_FILE: logFile,
          FAKE_BEHAVIOR: JSON.stringify({
            statuses: { 'http://127.0.0.1:8001/missing': 404 },
            waitTimeoutFor: 'Never appears',
            consoleByUrl: {
              'http://127.0.0.1:8001/noisy': [
                { type: 'log', text: 'harmless' },
                { type: 'error', text: 'ReferenceError in widget' }
              ]
            },
            errorsByUrl: {
              'http://127.0.0.1:8001/noisy': [{ text: 'Uncaught boom' }]
            }
          })
        })
      }
    )

    expect(mixed.captures).toEqual([
      { target: 'gone', variant: {}, status: 'missing', cause: 'not_found' },
      { target: 'timeout', variant: {}, status: 'missing', cause: 'not_found' },
      { target: 'noisy', variant: {}, status: 'captured', file: 'noisy.png', mediaType: 'image/png' }
    ])

    expect(mixed.problems).toEqual([
      expect.objectContaining({ target: 'gone', kind: 'not_found' }),
      expect.objectContaining({ target: 'timeout', kind: 'not_found' }),
      expect.objectContaining({
        target: 'noisy',
        kind: 'page_error',
        message: expect.stringContaining('noisy')
      }),
      expect.objectContaining({
        target: 'noisy',
        kind: 'page_error',
        message: expect.stringContaining('noisy')
      })
    ])

    const emptyBin = join(root, 'empty-bin')
    mkdirSync(emptyBin, { recursive: true })

    const missingTool = await runCapture(
      {
        address: 'http://127.0.0.1:8002',
        stateDir: join(root, 'no-state'),
        outDir: join(root, 'out-missing'),
        targets: [
          { id: 'one', locator: { path: '/one' } },
          { id: 'two', locator: { path: '/two' } }
        ],
        variant: {}
      },
      { env: { PATH: emptyBin } }
    )

    expect(missingTool.captures).toEqual([
      { target: 'one', variant: {}, status: 'missing', cause: 'tool_failed' },
      { target: 'two', variant: {}, status: 'missing', cause: 'tool_failed' }
    ])
    expect(missingTool.problems).toHaveLength(1)
    expect(missingTool.problems[0]?.kind).toBe('tool_failed')
    expect(missingTool.problems[0]?.message).toContain('agent-browser')
    expect(Option.isSome(Option.some(captureHook.run))).toBe(true)
  })
})

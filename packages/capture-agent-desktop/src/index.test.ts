import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { afterEach, describe, expect, it } from 'vitest'
import captureHook, { normalizeSnapshot, runCapture } from './index'

const tempDirs: string[] = []

const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)

  return dir
}

const RecordedCall = Schema.Struct({
  args: Schema.Array(Schema.String)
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

/** Writes a fake `agent-desktop` executable on PATH that logs calls and maintains view state across calls. */
const installFakeAgentDesktop = (binDir: string) => {
  mkdirSync(binDir, { recursive: true })
  const scriptPath = join(binDir, 'agent-desktop')

  const script = `#!/usr/bin/env bun
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const args = process.argv.slice(2)
const logFile = process.env.FAKE_LOG_FILE ?? ''
const stateFile = process.env.FAKE_STATE_FILE ?? ''
const behavior = process.env.FAKE_BEHAVIOR ? JSON.parse(process.env.FAKE_BEHAVIOR) : {}

if (logFile) {
  appendFileSync(logFile, JSON.stringify({ args }) + '\\n')
}

const readState = () => {
  if (stateFile && existsSync(stateFile)) return JSON.parse(readFileSync(stateFile, 'utf8'))
  return { view: 'initial', snapshotCount: 0 }
}

const writeState = (state) => {
  if (stateFile) writeFileSync(stateFile, JSON.stringify(state))
}

const ok = (command, data = {}) => {
  process.stdout.write(JSON.stringify({ version: '2.7', ok: true, command, data }) + '\\n')
  process.exit(0)
}

const fail = (command, code, message) => {
  process.stdout.write(JSON.stringify({ version: '2.7', ok: false, command, error: { code, message } }) + '\\n')
  process.exit(1)
}

const cmd = args[0]

if (cmd === 'set-appearance') {
  const mode = args[1]
  if (behavior.appearanceUnsupported) {
    fail('set-appearance', behavior.appearanceUnsupportedCode ?? 'NOT_SUPPORTED', behavior.appearanceUnsupportedMessage ?? 'Setting appearance is not supported on this platform')
  }
  ok('set-appearance', { appearance: mode })
}

if (cmd === 'list-windows') {
  if (behavior.listWindowsError) {
    fail('list-windows', behavior.listWindowsError.code, behavior.listWindowsError.message)
  }
  const appIdx = args.indexOf('--app')
  const app = appIdx === -1 ? '' : (args[appIdx + 1] ?? '')
  const state = readState()
  const baseWindows = behavior.windowsByApp?.[app] ?? []
  const windows = baseWindows.map((win) => {
    const titleOverride = behavior.titleByView?.[state.view]
    return titleOverride && win.id === behavior.dynamicWindowId ? { ...win, title: titleOverride } : win
  })
  ok('list-windows', { windows })
}

if (cmd === 'snapshot') {
  const state = readState()
  const count = state.snapshotCount + 1
  writeState({ ...state, snapshotCount: count })
  const tree = behavior.treeByView?.[state.view] ?? {
    role: 'window',
    children: [{ ref: '@s' + count + ':e1', role: 'text', name: state.view }]
  }
  ok('snapshot', { snapshot_id: 's' + count, tree })
}

if (cmd === 'open-url') {
  const url = args[1] ?? ''
  const state = readState()
  if (behavior.noopViews?.includes(url)) {
    ok('open-url', { url })
  }
  writeState({ ...state, view: url })
  ok('open-url', { url })
}

if (cmd === 'resize-window') {
  if (behavior.failResize) {
    fail('resize-window', behavior.failResize.code, behavior.failResize.message)
  }
  ok('resize-window', { action: 'resize' })
}

if (cmd === 'screenshot') {
  const outIdx = args.indexOf('--output')
  const outPath = outIdx === -1 ? args[args.length - 1] : args[outIdx + 1]
  const state = readState()
  mkdirSync(dirname(outPath), { recursive: true })
  const bytes = behavior.pngByView?.[state.view] ?? ('png-for-' + state.view)
  writeFileSync(outPath, bytes)
  ok('screenshot', { path: outPath })
}

fail(cmd ?? 'unknown', 'UNKNOWN_COMMAND', 'Unknown command: ' + String(cmd))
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

describe('normalizeSnapshot', () => {
  it('ignores regenerated snapshot_id values and ref prefixes while preserving structure', () => {
    const first = {
      snapshot_id: 's111',
      tree: {
        role: 'window',
        children: [{ name: 'Inbox', ref: '@s111:e1', role: 'button' }]
      }
    }

    const second = {
      tree: {
        children: [{ ref: '@s222:e1', role: 'button', name: 'Inbox' }],
        role: 'window'
      },
      snapshot_id: 's222'
    }

    expect(normalizeSnapshot(first)).toEqual(normalizeSnapshot(second))
  })
})

describe('@kitman-sh/capture-agent-desktop', () => {
  it('invokes app lookup, view open, appearance, resize, and screenshot commands into outDir', async () => {
    const root = makeTempDir('ad-ac1-')
    const binDir = join(root, 'bin')
    const outDir = join(root, 'out')
    const logFile = join(root, 'calls.jsonl')
    const stateFile = join(root, 'state.json')

    installFakeAgentDesktop(binDir)

    const result = await runCapture(
      {
        address: 'Kitman',
        stateDir: join(root, 'state'),
        outDir,
        targets: [{ id: 'inbox', locator: { window: 'Kitman Main', view: 'kitman://inbox' } }],
        variant: { width: 1280, height: 800, colorScheme: 'dark' }
      },
      {
        env: withPathEnv(binDir, {
          FAKE_LOG_FILE: logFile,
          FAKE_STATE_FILE: stateFile,
          FAKE_BEHAVIOR: JSON.stringify({
            windowsByApp: { Kitman: [{ id: 'w-42', title: 'Kitman Main', app: 'Kitman' }] },
            pngByView: { 'kitman://inbox': 'inbox-png-bytes' }
          })
        }),
        viewChangeTimeoutMs: 500,
        viewChangePollMs: 10
      }
    )

    expect(result.problems).toEqual([])
    expect(result.captures).toEqual([
      {
        target: 'inbox',
        variant: { width: 1280, height: 800, colorScheme: 'dark' },
        status: 'captured',
        file: 'inbox.png',
        mediaType: 'image/png'
      }
    ])
    expect(readFileSync(join(outDir, 'inbox.png'), 'utf8')).toBe('inbox-png-bytes')

    const commands = readCalls(logFile).map(call => call.args)
    expect(commands).toContainEqual(['set-appearance', 'dark'])
    expect(commands).toContainEqual(['list-windows', '--app', 'Kitman'])
    expect(commands).toContainEqual(['snapshot', '--window-id', 'w-42'])
    expect(commands).toContainEqual(['open-url', 'kitman://inbox'])
    expect(commands).toContainEqual(['resize-window', '--window-id', 'w-42', '--width', '1280', '--height', '800'])
    expect(commands).toContainEqual(['screenshot', '--window-id', 'w-42', '--output', join(outDir, 'inbox.png')])
  })

  it('captures two distinct PNGs for two views of one window and reports a no-op view as missing', async () => {
    const root = makeTempDir('ad-ac2-')
    const binDir = join(root, 'bin')
    const outDir = join(root, 'out')
    const logFile = join(root, 'calls.jsonl')
    const stateFile = join(root, 'state.json')

    installFakeAgentDesktop(binDir)

    const result = await runCapture(
      {
        address: 'Kitman',
        stateDir: join(root, 'state'),
        outDir,
        targets: [
          { id: 'inbox', locator: { window: 'Kitman Main', view: 'kitman://inbox' } },
          { id: 'settings', locator: { window: 'Kitman Main', view: 'kitman://settings' } },
          { id: 'stuck', locator: { window: 'Kitman Main', view: 'kitman://stuck' } }
        ],
        variant: {}
      },
      {
        env: withPathEnv(binDir, {
          FAKE_LOG_FILE: logFile,
          FAKE_STATE_FILE: stateFile,
          FAKE_BEHAVIOR: JSON.stringify({
            dynamicWindowId: 'w-7',
            windowsByApp: { Kitman: [{ id: 'w-7', title: 'Kitman Main', app: 'Kitman' }] },
            titleByView: {
              'kitman://inbox': 'Inbox — Kitman',
              'kitman://settings': 'Settings — Kitman',
              'kitman://stuck': 'Settings — Kitman'
            },
            noopViews: ['kitman://stuck'],
            pngByView: {
              'kitman://inbox': 'PNG-INBOX-BYTES',
              'kitman://settings': 'PNG-SETTINGS-BYTES'
            }
          })
        }),
        viewChangeTimeoutMs: 80,
        viewChangePollMs: 15
      }
    )

    expect(result.captures).toEqual([
      { target: 'inbox', variant: {}, status: 'captured', file: 'inbox.png', mediaType: 'image/png' },
      { target: 'settings', variant: {}, status: 'captured', file: 'settings.png', mediaType: 'image/png' },
      { target: 'stuck', variant: {}, status: 'missing', cause: 'not_found' }
    ])

    const inboxBytes = readFileSync(join(outDir, 'inbox.png'), 'utf8')
    const settingsBytes = readFileSync(join(outDir, 'settings.png'), 'utf8')
    expect(inboxBytes).not.toBe(settingsBytes)

    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toMatchObject({
      target: 'stuck',
      kind: 'not_found'
    })
    expect(result.problems[0]?.message).toContain('kitman://stuck')
  })

  it('sends different appearance commands for dark and light and reports unsupported appearance without capturing', async () => {
    const root = makeTempDir('ad-ac3-')
    const binDir = join(root, 'bin')
    const lightLog = join(root, 'light.jsonl')
    const darkLog = join(root, 'dark.jsonl')
    const plainLog = join(root, 'plain.jsonl')

    installFakeAgentDesktop(binDir)

    const behavior = JSON.stringify({
      windowsByApp: { Kitman: [{ id: 'w-1', title: 'Kitman Main' }] }
    })

    const lightResult = await runCapture(
      {
        address: 'Kitman',
        stateDir: join(root, 'state'),
        outDir: join(root, 'out-light'),
        targets: [{ id: 'main', locator: { window: 'Kitman Main' } }],
        variant: { colorScheme: 'light' }
      },
      { env: withPathEnv(binDir, { FAKE_LOG_FILE: lightLog, FAKE_BEHAVIOR: behavior }) }
    )

    const darkResult = await runCapture(
      {
        address: 'Kitman',
        stateDir: join(root, 'state'),
        outDir: join(root, 'out-dark'),
        targets: [{ id: 'main', locator: { window: 'Kitman Main' } }],
        variant: { colorScheme: 'dark' }
      },
      { env: withPathEnv(binDir, { FAKE_LOG_FILE: darkLog, FAKE_BEHAVIOR: behavior }) }
    )

    const plainResult = await runCapture(
      {
        address: 'Kitman',
        stateDir: join(root, 'state'),
        outDir: join(root, 'out-plain'),
        targets: [{ id: 'main', locator: { window: 'Kitman Main' } }],
        variant: {}
      },
      { env: withPathEnv(binDir, { FAKE_LOG_FILE: plainLog, FAKE_BEHAVIOR: behavior }) }
    )

    expect(lightResult.captures[0]?.status).toBe('captured')
    expect(darkResult.captures[0]?.status).toBe('captured')
    expect(plainResult.captures[0]?.status).toBe('captured')

    expect(readCalls(lightLog).map(call => call.args)).toContainEqual(['set-appearance', 'light'])
    expect(readCalls(darkLog).map(call => call.args)).toContainEqual(['set-appearance', 'dark'])
    expect(readCalls(plainLog).some(call => call.args[0] === 'set-appearance')).toBe(false)

    const unsupportedOut = join(root, 'out-unsupported')

    const unsupportedResult = await runCapture(
      {
        address: 'Kitman',
        stateDir: join(root, 'state'),
        outDir: unsupportedOut,
        targets: [
          { id: 'one', locator: { window: 'Kitman Main' } },
          { id: 'two', locator: { window: 'Kitman Main' } }
        ],
        variant: { colorScheme: 'dark' }
      },
      {
        env: withPathEnv(binDir, {
          FAKE_BEHAVIOR: JSON.stringify({
            appearanceUnsupported: true,
            windowsByApp: { Kitman: [{ id: 'w-1', title: 'Kitman Main' }] }
          })
        })
      }
    )

    expect(unsupportedResult.captures).toEqual([
      { target: 'one', variant: { colorScheme: 'dark' }, status: 'missing', cause: 'unsupported' },
      { target: 'two', variant: { colorScheme: 'dark' }, status: 'missing', cause: 'unsupported' }
    ])
    expect(unsupportedResult.problems).toHaveLength(1)
    expect(unsupportedResult.problems[0]?.kind).toBe('unsupported')
    expect(existsSync(join(unsupportedOut, 'one.png'))).toBe(false)

    const invalidVariantResult = await runCapture(
      {
        address: 'Kitman',
        stateDir: join(root, 'state'),
        outDir: join(root, 'out-invalid'),
        targets: [{ id: 'one', locator: { window: 'Kitman Main' } }],
        variant: { width: 800 }
      },
      { env: withPathEnv(binDir) }
    )

    expect(invalidVariantResult.captures).toEqual([
      { target: 'one', variant: { width: 800 }, status: 'missing', cause: 'unsupported' }
    ])
    expect(invalidVariantResult.problems[0]?.kind).toBe('unsupported')
  })

  it('reports missing windows, records unresizable windows while capturing them, and handles missing agent-desktop', async () => {
    const root = makeTempDir('ad-ac4-')
    const binDir = join(root, 'bin')
    const outDir = join(root, 'out')

    installFakeAgentDesktop(binDir)

    const missingWindow = await runCapture(
      {
        address: 'Kitman',
        stateDir: join(root, 'state'),
        outDir,
        targets: [{ id: 'ghost', locator: { window: 'Does Not Exist' } }],
        variant: {}
      },
      {
        env: withPathEnv(binDir, {
          FAKE_BEHAVIOR: JSON.stringify({
            windowsByApp: { Kitman: [{ id: 'w-1', title: 'Kitman Main' }] }
          })
        })
      }
    )

    expect(missingWindow.captures).toEqual([{ target: 'ghost', variant: {}, status: 'missing', cause: 'not_found' }])
    expect(missingWindow.problems).toHaveLength(1)
    expect(missingWindow.problems[0]).toMatchObject({ target: 'ghost', kind: 'not_found' })
    expect(missingWindow.problems[0]?.message).toContain('Does Not Exist')

    const appNotFound = await runCapture(
      {
        address: 'MissingApp',
        stateDir: join(root, 'state'),
        outDir,
        targets: [{ id: 'gone-app', locator: { window: 'Main' } }],
        variant: {}
      },
      {
        env: withPathEnv(binDir, {
          FAKE_BEHAVIOR: JSON.stringify({
            listWindowsError: { code: 'APP_NOT_FOUND', message: 'No running app matches MissingApp' }
          })
        })
      }
    )

    expect(appNotFound.captures).toEqual([{ target: 'gone-app', variant: {}, status: 'missing', cause: 'not_found' }])
    expect(appNotFound.problems[0]).toMatchObject({ target: 'gone-app', kind: 'not_found' })
    expect(appNotFound.problems[0]?.message).toContain('Main')

    const unresizable = await runCapture(
      {
        address: 'Kitman',
        stateDir: join(root, 'state'),
        outDir,
        targets: [{ id: 'fixed', locator: { window: 'Fixed Dialog' } }],
        variant: { width: 1024, height: 768 }
      },
      {
        env: withPathEnv(binDir, {
          FAKE_BEHAVIOR: JSON.stringify({
            windowsByApp: { Kitman: [{ id: 'w-9', title: 'Fixed Dialog' }] },
            failResize: { code: 'NOT_SUPPORTED', message: 'Window cannot be resized on Wayland' }
          })
        })
      }
    )

    expect(unresizable.captures).toEqual([
      {
        target: 'fixed',
        variant: { width: 1024, height: 768 },
        status: 'captured',
        file: 'fixed.png',
        mediaType: 'image/png'
      }
    ])
    expect(existsSync(join(outDir, 'fixed.png'))).toBe(true)
    expect(unresizable.problems).toHaveLength(1)
    expect(unresizable.problems[0]).toMatchObject({ target: 'fixed', kind: 'unsupported' })
    expect(unresizable.problems[0]?.message).toContain('Fixed Dialog')

    const emptyBin = join(root, 'empty-bin')
    mkdirSync(emptyBin, { recursive: true })

    const missingTool = await runCapture(
      {
        address: 'Kitman',
        stateDir: join(root, 'state'),
        outDir: join(root, 'out-missing'),
        targets: [
          { id: 'one', locator: { window: 'Kitman Main' } },
          { id: 'two', locator: { window: 'Kitman Main' } }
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
    expect(missingTool.problems[0]?.message).toContain('agent-desktop')
    expect(Option.isSome(Option.some(captureHook.run))).toBe(true)
  })
})

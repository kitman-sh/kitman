import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { commandUse, maxReadChars, useOf, type ToolUse } from './shell-command'

/** Kitman's tools that wait on a person, or return at once and change nothing in the workspace. */
const waitingTools = 'mcp__kitman__(?:ask|submit_output|session_update)'

const lookingTools =
  'Read|Grep|Glob|TaskOutput|ToolSearch|mcp__kitman__(?:check_output|wait_run|step_brief|skills|search_run_files|run_file|test_failures)'

const waitingTool = new RegExp(`^(?:${waitingTools})$`)

const lookingTool = new RegExp(`^(?:${lookingTools})$`)

const waitingCall = new RegExp(String.raw`(?<![\w$.])(?:tools\s*\.\s*)?${waitingTools}(?![\w$])`, 'g')

const lookingCall = new RegExp(String.raw`(?<![\w$.])tools\s*\.\s*(?:${lookingTools})(?![\w$])`, 'g')

const toolByName = /(?<![\w$.])tools\s*\[\s*(['"`])(\w+)\1\s*\]/g

/** A Kitman Code Mode operation that only reads. */
const readingOperation = /(?<![\w$.])kitman(?:\.\w+){1,4}\.(?:list|get|read|search|show|find|describe)\w*\s*\(/g

const operationsUse = (code: string): ToolUse =>
  code.length <= maxReadChars && !/kitman/.test(code.replace(readingOperation, '')) ? 'looks' : 'works'

/** The calls whose text says what they run, each matched up to where that text starts. */
const callsByText = [
  { call: /(?<![\w$.])\$\s*\(?\s*$/, use: commandUse },
  { call: /(?<![\w$.])tools\s*\.\s*Bash\s*\(\s*\{(?:[^(){}]*,)?\s*command\s*:\s*$/, use: commandUse },
  { call: /(?<![\w$.])tools\s*\.\s*mcp__kitman__execute\s*\(\s*\{(?:[^(){}]*,)?\s*code\s*:\s*$/, use: operationsUse }
]

/** The harmless call that stands for one whose text says it does no work. */
const standIns = { waits: 'sleep', looks: 'kitmanLook', polls: 'kitmanPoll' } as const

const harmlessCalls = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'await',
  'async',
  'typeof',
  'of',
  'in',
  'sleep',
  'setTimeout',
  'clearTimeout',
  'log',
  'preview',
  'resolve',
  'searchTools',
  'describeTool',
  'String',
  'Number',
  'Boolean',
  'Promise',
  'Date',
  'Error'
])

const harmlessObjects = /^(?:(?:console|JSON|Math|Date|Promise|Object|Array|Number|String)\s*\.|self\s*\.\s*log$)/

const harmlessMethods = new Set([
  'then',
  'catch',
  'finally',
  'map',
  'filter',
  'find',
  'some',
  'every',
  'includes',
  'join',
  'at',
  'push',
  'slice',
  'split',
  'trim',
  'toString',
  'toISOString',
  'test',
  'match',
  'replace',
  'startsWith',
  'endsWith',
  'text',
  'lines',
  'json',
  'exists',
  'nothrow',
  'quiet',
  'timeout'
])

const sleepingCalls = new Set(['sleep', 'setTimeout', standIns.polls])

const lookingCalls = new Set(['file', standIns.looks, standIns.polls])

/** A name that gives a script every tool, even where it is not called, as in `commands.map($)`. */
const anyTool = /(?<![\w$.])(?:\$|tools|eval|Function)(?![\w$])/

const calls = /(?<![\w$])((?:\??\.\s*)?[\w$]+(?:\s*\??\.\s*[\w$]+)*)\s*(?:\?\.\s*)?\(/g

const callOfAnExpression = /[\])]\s*(?:\?\.\s*)?\(/

/** Where an expression starts, a `/` opens a regular expression; after a `)` or `}` it may do either. */
const expressionStarts = /(?:^|[(,=:[!&|?{};+\-*%<>~^]|\breturn|\btypeof)\s*$/

const regularExpression = /\/(?:[^\\/\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y

const quoted = { '"': /"(?:[^\\\n"]|\\[^])*"/y, "'": /'(?:[^\\\n']|\\[^])*'/y }

const unescaped = (text: string) => text.replace(/\\([^])/g, (_, char: string) => (char === 'n' ? '\n' : char))

const templateText = /(?:[^\\`$]|\\[^]|\$(?!\{))*/y

/**
 * What the script runs, without its comments and the text of its strings and templates. Undefined when they cannot be
 * told from its code.
 */
const codeAlone = (script: string): string | undefined => {
  let code = ''
  let at = 0
  let braces = 0
  /** The templates whose expression is being read: where each started, its text, and the braces open around it. */
  const templates: { readonly from: number; readonly text: string; readonly braces: number }[] = []

  const take = (pattern: RegExp) => {
    pattern.lastIndex = at
    const taken = pattern.exec(script)?.[0]
    at += taken?.length ?? 0

    return taken
  }

  /** Puts a stand-in for the call that runs `text`, which starts at `from` in the code, when it does no work. */
  const standIn = (from: number, text: string) => {
    const before = code.slice(Math.max(0, from - 512), from)
    const tagged = /\$\s*$/.test(before)

    // The text goes on in another expression, as in `$('sleep 1; ' + command)`.
    if (!tagged && !/^\s*[,)}]/.test(script.slice(at, at + 64))) return
    const run = tagged ? text.replace(/\\([`$])/g, '$1') : unescaped(text)

    for (const { call, use } of callsByText) {
      const start = call.exec(before)?.index
      const does = start === undefined ? 'works' : use(run)

      if (start === undefined || does === 'works') continue
      const callee = /^(?:\$|tools\s*\.\s*\w+)/.exec(before.slice(start))?.[0].length ?? 0
      const calledAt = from - before.length + start
      code = code.slice(0, calledAt) + standIns[does] + code.slice(calledAt + callee)

      return
    }
  }

  /** Reads template text up to the template's end or its next expression; false when it never ends. */
  const takeTemplate = (from: number, earlier: string) => {
    const text = earlier + (take(templateText) ?? '')
    const ended = script[at] === '`'

    if (!ended && script[at] !== '$') return false
    at += ended ? 1 : 2
    code += ended ? '0)' : '('

    if (ended) standIn(from, text)
    else templates.push({ from, text: `${text}0`, braces })

    return true
  }

  while (at < script.length) {
    const char = script[at] ?? ''

    if (script.startsWith('//', at)) {
      take(/[^\n]*/y)
    } else if (script.startsWith('/*', at)) {
      if (take(/\/\*[^]*?\*\//y) === undefined) return undefined
    } else if (char === '/' && expressionStarts.test(code.slice(-64))) {
      if (take(regularExpression) === undefined) return undefined
      code += '0'
    } else if (char === '/' && /[)}]\s*$/.test(code.slice(-64))) {
      return undefined
    } else if (char === '"' || char === "'") {
      const text = take(quoted[char])

      if (text === undefined) return undefined
      const from = code.length
      code += '0'
      standIn(from, text.slice(1, -1))
    } else if (char === '`') {
      const from = code.length
      at += 1
      code += '('

      if (!takeTemplate(from, '')) return undefined
    } else if (char === '}' && templates.at(-1)?.braces === braces) {
      const { from, text } = templates.pop() ?? { from: 0, text: '' }
      at += 1
      code += ')'

      if (!takeTemplate(from, text)) return undefined
    } else {
      if (char === '{') braces += 1

      if (char === '}') braces -= 1
      code += char
      at += 1
    }
  }

  return code
}

/**
 * What a Claude Code REPL script can do while it runs, read from its text because Claude Code writes a script's calls to
 * the session only once it ends. Whatever is not known to be harmless works.
 */
export const scriptUse = (script: string): ToolUse => {
  if (script.length > maxReadChars) return 'works'

  const code = codeAlone(script.replace(toolByName, 'tools.$2'))
    ?.replace(waitingCall, standIns.waits)
    .replace(lookingCall, standIns.looks)

  if (code === undefined || anyTool.test(code) || callOfAnExpression.test(code)) return 'works'
  const called = [...code.matchAll(calls)].map(([, name = '']) => name)
  const waits = (name: string) => sleepingCalls.has(name)
  const looks = (name: string) => lookingCalls.has(name)

  const harmless = (name: string) =>
    harmlessCalls.has(name) ||
    harmlessObjects.test(name) ||
    (name.includes('.') && harmlessMethods.has(name.split('.').at(-1)?.trim() ?? ''))

  if (!called.every(name => waits(name) || looks(name) || harmless(name))) return 'works'

  // A script that runs nothing, such as one awaiting an ask it kept, can only wait.
  return called.some(looks) ? useOf({ waits: called.some(waits), looks: true }) : 'waits'
}

/** What a call of a Claude Code tool can do while it runs. */
export const toolUse = (name: string, input: JsonValue | undefined): ToolUse => {
  if (waitingTool.test(name)) return 'waits'

  if (lookingTool.test(name)) return 'looks'
  const { code, command } = RuntimeType.isJsonObject(input) ? input : {}

  if (name === 'REPL' && RuntimeType.isString(code)) return scriptUse(code)

  if (name === 'mcp__kitman__execute' && RuntimeType.isString(code)) return operationsUse(code)

  return name === 'Bash' && RuntimeType.isString(command) ? commandUse(command) : 'works'
}

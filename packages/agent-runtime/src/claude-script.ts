/** What a Code Mode script can do while it runs: only wait, look again between sleeps, or work. */
export type ScriptUse = 'waits' | 'polls' | 'works'

/** Kitman's tools that wait on a person, or return at once and change nothing in the workspace. */
const waitingTool = /(?<![\w$.])(?:tools\s*\.\s*)?mcp__kitman__(?:ask|submit_output|session_update)(?![\w$])/g

const toolByName = /(?<![\w$.])tools\s*\[\s*(['"`])(\w+)\1\s*\]/g

const sleepCommand = /^\s*sleep\s+[\d.]+[smh]?\s*$/

const lookingCommand = /^\s*(?:cat|tail|head|grep|rg|ls|wc|pgrep|ps|kitman run show)\s/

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

/** Longer scripts are taken to work: the agent writes them, and they are read on the Runner's one thread. */
const maxScriptChars = 16 * 1024

const lookingCalls = new Set(['look', 'file'])

/** A name that gives a script every tool, even where it is not called, as in `commands.map($)`. */
const anyTool = /(?<![\w$.])(?:\$|tools|eval|Function)(?![\w$])/

const calls = /(?<![\w$])((?:\??\.\s*)?[\w$]+(?:\s*\??\.\s*[\w$]+)*)\s*(?:\?\.\s*)?\(/g

const callOfAnExpression = /[\])]\s*(?:\?\.\s*)?\(/

/** Where an expression starts, a `/` opens a regular expression, whose quotes would be read as strings. */
const expressionStarts = /(?:^|[(,=:[!&|?{};+\-*%<>~^]|\breturn|\btypeof)\s*$/

const quoted = { '"': /"(?:[^\\\n"]|\\[^])*"/y, "'": /'(?:[^\\\n']|\\[^])*'/y }

const templateText = /(?:[^\\`$]|\\[^]|\$(?!\{))*/y

/**
 * What the script runs, without its comments and the text of its strings and templates. Undefined when they cannot be
 * told from its code.
 */
const codeAlone = (script: string): string | undefined => {
  let code = ''
  let at = 0
  let braces = 0
  /** How many braces were open around each template expression being read. */
  const expressions: number[] = []

  const take = (pattern: RegExp) => {
    pattern.lastIndex = at
    const taken = pattern.exec(script)?.[0]
    at += taken?.length ?? 0

    return taken
  }

  /** Reads template text up to the template's end or its next expression; undefined when it never ends. */
  const takeTemplate = () => {
    const text = take(templateText) ?? ''
    const ended = script[at] === '`'

    if (!ended && script[at] !== '$') return undefined
    at += ended ? 1 : 2

    if (!ended) expressions.push(braces)
    code += ended ? '0)' : '('

    return { text, ended }
  }

  while (at < script.length) {
    const char = script[at] ?? ''

    if (script.startsWith('//', at)) {
      take(/[^\n]*/y)
    } else if (script.startsWith('/*', at)) {
      if (take(/\/\*[^]*?\*\//y) === undefined) return undefined
    } else if (char === '/' && expressionStarts.test(code.slice(-64))) {
      return undefined
    } else if (char === '"' || char === "'") {
      if (take(quoted[char]) === undefined) return undefined
      code += '0'
    } else if (char === '`') {
      const before = code
      at += 1
      code += '('
      const template = takeTemplate()

      if (template === undefined) return undefined
      const command = /(?<![\w$.])\$\s*$/.exec(before)

      if (command !== null) {
        const only = template.ended && sleepCommand.test(template.text)
        const name = only ? 'sleep' : lookingCommand.test(template.text) ? 'look' : '$'
        code = before.slice(0, command.index) + name + code.slice(before.length)
      }
    } else if (char === '}' && expressions.at(-1) === braces) {
      expressions.pop()
      at += 1
      code += ')'

      if (takeTemplate() === undefined) return undefined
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
export const scriptUse = (script: string): ScriptUse => {
  if (script.length > maxScriptChars) return 'works'
  const code = codeAlone(script.replace(toolByName, 'tools.$2'))?.replace(waitingTool, 'sleep')

  if (code === undefined || anyTool.test(code) || callOfAnExpression.test(code)) return 'works'
  const called = [...code.matchAll(calls)].map(([, name = '']) => name)
  const looks = (name: string) => lookingCalls.has(name)

  const harmless = (name: string) =>
    harmlessCalls.has(name) ||
    harmlessObjects.test(name) ||
    (name.includes('.') && harmlessMethods.has(name.split('.').at(-1)?.trim() ?? ''))

  if (!called.every(name => looks(name) || harmless(name))) return 'works'

  if (!called.some(looks)) return 'waits'

  return called.includes('sleep') ? 'polls' : 'works'
}

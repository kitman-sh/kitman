/** What a tool call can do while it runs: only wait, look between waits, only look, or work. */
export type ToolUse = 'waits' | 'polls' | 'looks' | 'works'

/** Longer texts are taken to work: the agent writes them, and they are read on the Runner's one thread. */
export const maxReadChars = 16 * 1024

/** What something made of these parts does; nothing at all is a look. */
export const useOf = (does: { readonly waits: boolean; readonly looks: boolean }): ToolUse =>
  does.waits ? (does.looks ? 'polls' : 'waits') : 'looks'

const beforeCommand =
  /^(?:(?:while|until|if|elif|then|else|do|!|\{|time)(?:\s+|$)|\w+=\S*(?:\s+|$)|timeout\s+[\d.]+[smhd]?\s+)*/

const neutral =
  /^(?:$|(?:done|fi|\}|break|continue|exit|:|true|false|echo|printf|date|seq|cd|pwd|test|\[|\[\[)(?:\s|$)|for\s+\w+\s+in\s)/

const sleeping = /^sleep\s/

const looking = new RegExp(
  '^(?:' +
    [
      'cat|tail|head|grep|egrep|rg|ls|wc|pgrep|ps|stat|cut|tr|jq',
      String.raw`sed\s+-n(?!.*\s-i)`,
      String.raw`kitman\s+(?:inbox|(?:run|task|cr)\s+(?:show|list|files|test-failures|wait|follow))`,
      String.raw`git\s+(?:-C\s+\S+\s+)?(?:status|log|diff|show|rev-parse|ls-remote)`,
      String.raw`gh\s+(?:run|pr|issue|release)\s+(?:view|list|status|checks|watch)`,
      String.raw`glab\s+(?:ci|mr|issue|release)\s+(?:view|list|status|get)`,
      String.raw`curl(?=(?:\s+(?:-[sSfLkim]+|--(?:silent|fail|location|show-error)|(?:--max-time\s+)?\d+|https?:\S+))+$)`
    ].join('|') +
    String.raw`)(?:\s|$)`
)

const keptInQuotes = /[^\w./:=%+,@-]/g

const harmlessRedirect = /(?:&|\d)?>>?\s*\/dev\/null(?![\w/.-])|\d?>&[\d-]/y

/**
 * Each simple command a shell command runs, with those in its substitutions and subshells. Undefined when it writes to
 * a file, starts something in the background, or cannot be told apart.
 */
const simpleCommands = (command: string): readonly string[] | undefined => {
  const found: string[] = []
  /** The commands being read, outermost first, and whether each goes on inside double quotes. */
  const open = [{ text: '', quoted: false }]
  let at = 0

  const take = (pattern: RegExp) => {
    pattern.lastIndex = at
    const taken = pattern.exec(command)?.[0]
    at += taken?.length ?? 0

    return taken
  }

  while (at < command.length) {
    const current = open.at(-1)

    if (current === undefined) return undefined
    const char = command[at] ?? ''

    if (char === '\\') {
      current.text += command[at + 1] === '\n' ? ' ' : '_'
      at += 2
    } else if (char === '`' || command.startsWith('<<', at)) {
      return undefined
    } else if (take(/\$\(\([^()]*\)\)|\$\{[^{}$`]*\}/y) !== undefined) {
      current.text += '0'
    } else if (take(/\$\(/y) !== undefined) {
      current.text += '0'
      open.push({ text: '', quoted: false })
    } else if (char === '"') {
      current.quoted = !current.quoted
      at += 1
    } else if (current.quoted) {
      current.text += char.replace(keptInQuotes, '_')
      at += 1
    } else if (char === "'") {
      const text = take(/'[^']*'/y)

      if (text === undefined) return undefined
      current.text += text.slice(1, -1).replace(keptInQuotes, '_')
    } else if (take(harmlessRedirect) !== undefined || (/(?:^|\s)$/.test(current.text.slice(-1)) && take(/#[^\n]*/y))) {
      continue
    } else if (char === '>') {
      return undefined
    } else if (take(/&&|\|\|?|;|\n/y) !== undefined) {
      found.push(current.text)
      current.text = ''
    } else if (char === '&') {
      return undefined
    } else if (char === '(') {
      open.push({ text: '', quoted: false })
      at += 1
    } else if (char === ')') {
      found.push(current.text)
      open.pop()
      at += 1
    } else {
      current.text += char
      at += 1
    }
  }

  const [outermost, ...unclosed] = open

  return outermost === undefined || outermost.quoted || unclosed.length > 0 ? undefined : [...found, outermost.text]
}

/** What a shell command can do while it runs, read from its text. Whatever is not known to be harmless works. */
export const commandUse = (command: string): ToolUse => {
  const commands = command.length > maxReadChars ? undefined : simpleCommands(command)

  if (commands === undefined) return 'works'
  const run = commands.map(text => text.trim().replace(beforeCommand, ''))
  const waits = run.filter(text => sleeping.test(text))
  const looks = run.filter(text => looking.test(text))
  const rest = run.filter(text => neutral.test(text))

  return waits.length + looks.length + rest.length < run.length
    ? 'works'
    : useOf({ waits: waits.length > 0, looks: looks.length > 0 })
}

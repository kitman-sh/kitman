/** The words of each simple command in a shell script, with those of its subshells and command substitutions. */
const simpleCommands = (script: string) => {
  const commands: (readonly string[])[] = []
  let at = 0

  /** Where `text` is next, or the script's end. */
  const next = (text: string) => {
    const found = script.indexOf(text, at)

    return found === -1 ? script.length : found
  }

  const read = (closer?: ')' | '`') => {
    let words: string[] = []
    let word: string | undefined
    let inQuotes = false
    let isRedirectTarget = false

    const add = (text: string) => {
      word = (word ?? '') + text
    }

    const endWord = () => {
      if (word === undefined) return

      if (!isRedirectTarget) words.push(word)
      word = undefined
      isRedirectTarget = false
    }

    const endCommand = () => {
      endWord()

      if (words.length > 0) commands.push(words)
      words = []
      isRedirectTarget = false
    }

    while (at < script.length) {
      const char = script.charAt(at)
      at += 1

      if (char === '\\') {
        if (script.charAt(at) !== '\n') add(script.charAt(at))
        at += 1
      } else if (char === '"') {
        inQuotes = !inQuotes
        add('')
      } else if (char === '$' && script.charAt(at) === '(') {
        at += 1
        add('')
        read(')')
      } else if (char === '`' && closer !== '`') {
        add('')
        read('`')
      } else if (inQuotes) {
        add(char)
      } else if (char === closer) {
        break
      } else if (char === "'") {
        const end = next("'")
        add(script.slice(at, end))
        at = end + 1
      } else if (char === '#' && word === undefined) {
        at = next('\n')
      } else if (char === '(') {
        endCommand()
        read(')')
      } else if (char === '<' || char === '>') {
        // The number of the file descriptor is no word of the command.
        if (word !== undefined && /^\d+$/u.test(word)) word = undefined
        endWord()

        while (/[<>&|]/u.test(script.charAt(at))) at += 1
        isRedirectTarget = true
      } else if (/[;&|)\n]/u.test(char)) {
        endCommand()
      } else if (/\s/u.test(char)) {
        endWord()
      } else {
        add(char)
      }
    }

    endCommand()
  }

  read()

  return commands
}

const reservedWords = new Set(['!', '{', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', 'time'])

const assignment = /^[A-Za-z_]\w*\+?=/u

/** Programs that run the command their arguments end with. */
const launchers = new Set('command env exec ionice nice nohup setsid stdbuf sudo time timeout xargs'.split(' '))

const optionWithValue = /^(?:-[ugs]|--(?:user|group|signal|unset))$/u

const optionOrNumber = /^(?:-.*|[\d.]+[smhd]?)$/u

const nameOf = (program = '') => program.slice(program.lastIndexOf('/') + 1)

const isDocker = (word: string | undefined) => /^docker(?:-compose)?$/u.test(nameOf(word))

const fromProgram = (words: readonly string[]) => {
  const start = words.findIndex(word => !reservedWords.has(word) && !assignment.test(word))

  return start === -1 ? [] : words.slice(start)
}

/** The program that `words`, from their first program, end up running. */
const launched = (words: readonly string[]) => {
  let at = 0

  while (launchers.has(nameOf(words[at]))) {
    at += 1

    for (let word = words[at]; word !== undefined; word = words[at]) {
      if (optionWithValue.test(word)) at += 2
      else if (optionOrNumber.test(word) || assignment.test(word)) at += 1
      else break
    }
  }

  return words[at]
}

const looksForDocker = ([program, ...args]: readonly string[]) =>
  (['which', 'type', 'hash'].includes(nameOf(program)) || (program === 'command' && /^-[vV]$/u.test(args[0] ?? ''))) &&
  args.some(isDocker)

/**
 * Whether a check's command itself starts Docker and counts on it being there, as far as its words tell: one that looks
 * for Docker first decides itself what to do without it.
 */
export const needsDocker = (command: string) => {
  const commands = simpleCommands(command).map(fromProgram)

  return !commands.some(looksForDocker) && commands.some(words => isDocker(launched(words)))
}

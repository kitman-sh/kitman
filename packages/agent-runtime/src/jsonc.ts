const closing = /(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*[}\]]/y

const closesNext = (text: string, at: number) => {
  closing.lastIndex = at

  return closing.test(text)
}

/** JSON from JSONC, as Bun's lockfile and devcontainer.json are written: drops comments and trailing commas outside strings. */
export const jsonFromJsonc = (text: string) => {
  let json = ''

  for (let at = 0; at < text.length; at++) {
    const char = text[at]

    if (char === '"') {
      const from = at

      for (at++; at < text.length && text[at] !== '"'; at++) if (text[at] === '\\') at++
      json += text.slice(from, at + 1)
    } else if (char === '/' && text[at + 1] === '/') {
      while (at < text.length && text[at] !== '\n') at++
    } else if (char === '/' && text[at + 1] === '*') {
      at = text.indexOf('*/', at + 2)

      if (at === -1) return json
      at++
    } else if (char !== ',' || !closesNext(text, at + 1)) json += char
  }

  return json
}

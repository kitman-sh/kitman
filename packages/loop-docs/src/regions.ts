/** A Markdown page's TypeScript blocks, named or not, each with the line its fence opens on. */
export const typescriptBlocks = (markdown: string) =>
  [...markdown.matchAll(/^```ts(?: \[[^\]\n]+\])?\n([\s\S]*?)^```$/gmu)].map(match => ({
    code: match[1] ?? '',
    line: markdown.slice(0, match.index).split('\n').length
  }))

const dedented = (lines: readonly string[]) => {
  const indent = Math.min(...lines.flatMap(line => (line.trim() === '' ? [] : [line.length - line.trimStart().length])))

  return lines.map(line => line.slice(indent)).join('\n')
}

/** The code between each `// #region <name>` and the `// #endregion` after it, dedented, as a guide shows it. */
export const regions = (source: string) => {
  const found: string[] = []
  const open: string[][] = []

  for (const line of source.split('\n')) {
    if (/^\s*\/\/ #endregion/u.test(line)) {
      const region = open.pop()

      if (region !== undefined) found.push(`${dedented(region)}\n`)
    } else if (/^\s*\/\/ #region /u.test(line)) open.push([])
    else for (const region of open) region.push(line)
  }

  return found
}

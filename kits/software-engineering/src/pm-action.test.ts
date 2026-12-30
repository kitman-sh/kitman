import { describe, expect, it } from 'bun:test'
import { Glob } from 'bun'

/** The one module that journals a PM's action, and requires its typed fact. */
const journalsActions = 'pm-action.ts'

describe('what a PM did', () => {
  it('is journaled only through pm-action.ts, which requires a typed fact', async () => {
    const sources = [...new Glob('*.ts').scanSync(import.meta.dir)].filter(
      name => !/\.test(-support)?\.ts$/u.test(name)
    )

    const untyped: string[] = []

    for (const name of sources) {
      const source = await Bun.file(`${import.meta.dir}/${name}`).text()
      const imported = /import\s*\{([^}]*)\}\s*from '@kitman-sh\/sdk\/loop'/gu

      const importsAction = [...source.matchAll(imported)].some(([, names = '']) =>
        names.split(',').some(given => /^action(\s|$)/u.test(given.trim()))
      )

      if (importsAction && name !== journalsActions) untyped.push(name)
    }

    const actionSource = await Bun.file(`${import.meta.dir}/${journalsActions}`).text()

    expect(sources).toContain(journalsActions)
    expect(actionSource).toMatch(/readonly\s+fact:\s*PmFact\b/u)
    expect(untyped).toEqual([])
  })
})

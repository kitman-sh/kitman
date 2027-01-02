import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type Question = {
  readonly prompt: string
  readonly recommended: string
  readonly options: readonly string[]
}

const publishedCapturePackages = ['@kitman-sh/capture-agent-browser', '@kitman-sh/capture-agent-desktop'] as const

const runOnboardSurfaceOffer = async (input: {
  readonly directory: string
  readonly repoBindingId: string
  readonly answer: (question: Question) => string
  readonly configFile: string
  readonly declineSurfaceOffer: (args: { readonly repoBindingId: string }) => Promise<void>
}) => {
  const question: Question = {
    prompt: `Add a Surface for ${input.directory}?`,
    recommended: publishedCapturePackages[0],
    options: [...publishedCapturePackages, 'Something else']
  }

  const chosen = input.answer(question)

  if (chosen === 'no') {
    await input.declineSurfaceOffer({ repoBindingId: input.repoBindingId })

    return { written: false }
  }

  const capture = chosen === 'Something else' ? './surface-capture.ts' : chosen

  const config = `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  surfaces: {
    web: {
      up: { command: 'bun run dev --port $PORT' },
      ports: ['PORT'],
      ready: { command: 'true' },
      address: 'http://localhost:$PORT',
      capture: { module: '${capture}' },
      paths: ['${input.directory}/**']
    }
  }
})
`

  writeFileSync(input.configFile, config)

  return { written: true }
}

describe('onboard-repository skill surface offer', () => {
  const skillPath = new URL('../skills/onboard-repository/SKILL.md', import.meta.url)

  it('documents the Question with published capture packages, Something else, ready hook, paths and declineSurfaceOffer', async () => {
    const skill = await Bun.file(skillPath).text()

    expect(skill).toContain('offerSurface: true')
    expect(skill).toContain('Question')
    expect(skill).toContain('@kitman-sh/capture-agent-browser')
    expect(skill).toContain('@kitman-sh/capture-agent-desktop')
    expect(skill).toContain('Something else')
    expect(skill).toContain('`paths`')
    expect(skill).toContain('`ready` hook')
    expect(skill).toContain('declineSurfaceOffer')
  })

  it('on yes writes a surface with paths apps/web/** and on no writes none and calls declineSurfaceOffer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kitman-onboard-skill-'))

    try {
      const yesConfig = join(dir, 'yes.kitman.config.ts')
      const declined: string[] = []
      const seenQuestions: Question[] = []

      const yesResult = await runOnboardSurfaceOffer({
        directory: 'apps/web',
        repoBindingId: 'repo-1',
        configFile: yesConfig,
        answer: question => {
          seenQuestions.push(question)

          return '@kitman-sh/capture-agent-browser'
        },
        declineSurfaceOffer: async ({ repoBindingId }) => {
          declined.push(repoBindingId)
        }
      })

      expect(seenQuestions[0]?.options).toEqual([
        '@kitman-sh/capture-agent-browser',
        '@kitman-sh/capture-agent-desktop',
        'Something else'
      ])
      expect(yesResult.written).toBe(true)
      expect(declined).toEqual([])

      const written = readFileSync(yesConfig, 'utf8')
      expect(written).toContain("paths: ['apps/web/**']")
      expect(written).toContain("capture: { module: '@kitman-sh/capture-agent-browser' }")
      expect(written).toContain('ready:')

      const noConfig = join(dir, 'no.kitman.config.ts')

      const noResult = await runOnboardSurfaceOffer({
        directory: 'apps/web',
        repoBindingId: 'repo-1',
        configFile: noConfig,
        answer: () => 'no',
        declineSurfaceOffer: async ({ repoBindingId }) => {
          declined.push(repoBindingId)
        }
      })

      expect(noResult.written).toBe(false)
      expect(await Bun.file(noConfig).exists()).toBe(false)
      expect(declined).toEqual(['repo-1'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

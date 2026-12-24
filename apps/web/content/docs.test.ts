import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'

const root = fileURLToPath(new URL('../../../', import.meta.url))

const docsDir = resolve(root, 'apps/web/content/docs')

const read = (path: string) => readFileSync(path, 'utf8')

const webDocs = readdirSync(docsDir).map(name => resolve(docsDir, name))

const operatorDocs = [
  ...readdirSync(resolve(root, 'docs/operations')).map(name => resolve(root, 'docs/operations', name)),
  resolve(root, 'docs/runbooks/enterprise-forges.md'),
  resolve(root, 'README.md')
]

const onboardingDocs = [
  ...['getting-started.md', 'cli.md', 'runner-operations.md'].map(name => resolve(docsDir, name)),
  ...operatorDocs
]

const cliSource = read(resolve(root, 'apps/cli/src/commands.ts')) + read(resolve(root, 'apps/cli/src/init.ts'))

const cliHelp = read(resolve(root, 'apps/cli/src/command-help.ts'))

const anchorOf = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N} _-]/gu, '')
    .replaceAll(' ', '-')

const anchorsIn = (path: string) => [...read(path).matchAll(/^#{1,6} (.+)$/gmu)].map(match => anchorOf(match[1] ?? ''))

const shownCommands = (path: string) =>
  [...read(path).matchAll(/```sh\n([\s\S]*?)```/gu)].flatMap(block =>
    (block[1] ?? '').split('\n').flatMap(line => (line.trim().startsWith('kitman ') ? [line.trim()] : []))
  )

const unresolved = (target: string, anchor: string | undefined) =>
  !existsSync(target) || (anchor !== undefined && !anchorsIn(target).includes(anchor))

describe('documentation', () => {
  const gettingStarted = read(resolve(docsDir, 'getting-started.md'))

  test('getting started begins in the web and never asks for kitman init', () => {
    const firstSection = gettingStarted.split('\n## ')[1] ?? ''

    expect(firstSection).toContain('**Continue with GitHub**')
    expect(gettingStarted).not.toContain('kitman init')
  })

  test('every kitman command the docs show exists', () => {
    const missing = onboardingDocs.flatMap(path =>
      shownCommands(path).filter(line => {
        const [, command = '', sub] = line.split(/\s+/u)
        const named = sub !== undefined && /^[a-z][a-z-]*$/u.test(sub)

        const known = !named || cliSource.includes(`'${sub}'`) || cliHelp.includes(`  kitman ${command} ${sub} `)

        return !cliSource.includes(`command === '${command}'`) || !known
      })
    )

    expect(missing).toEqual([])
  })

  test('links between the web docs and their heading anchors resolve', () => {
    const broken = webDocs.flatMap(path =>
      [...read(path).matchAll(/\]\(\/docs\/([a-z-]+)(?:#([a-z0-9-]+))?\)/gu)].flatMap(([link, slug = '', anchor]) =>
        unresolved(resolve(docsDir, `${slug}.md`), anchor) ? [`${path}: ${link}`] : []
      )
    )

    expect(broken).toEqual([])
  })

  test('relative links in the operator docs and their heading anchors resolve', () => {
    const broken = operatorDocs.flatMap(path =>
      [...read(path).matchAll(/\]\((?!https?:|\/|#)([^)#\s]+)(?:#([^)\s]+))?\)/gu)].flatMap(
        ([link, file = '', anchor]) => (unresolved(resolve(dirname(path), file), anchor) ? [`${path}: ${link}`] : [])
      )
    )

    expect(broken).toEqual([])
  })
})

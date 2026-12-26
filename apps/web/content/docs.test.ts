import { movedGuides } from '@kitman/core/plain-guide'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import { docsGroups } from './docs-groups'

const root = fileURLToPath(new URL('../../../', import.meta.url))

const docsDir = resolve(root, 'apps/web/content/docs')

const read = (path: string) => readFileSync(path, 'utf8')

const webDocs = readdirSync(docsDir, { recursive: true, encoding: 'utf8' }).flatMap(name =>
  name.endsWith('.md') ? [resolve(docsDir, name)] : []
)

const operatorDocs = [
  ...readdirSync(resolve(root, 'docs/operations')).map(name => resolve(root, 'docs/operations', name)),
  resolve(root, 'docs/runbooks/enterprise-forges.md'),
  resolve(root, 'README.md')
]

/** A guide's file: `loops` is `loops/index.md`. */
const guideFile = (path: string) => {
  const file = resolve(docsDir, `${path}.md`)

  return existsSync(file) ? file : resolve(docsDir, path, 'index.md')
}

const usage = read(resolve(root, 'apps/cli/src/command-help.ts')).replaceAll('${missionNoun.command}', 'mission')

/** Whether `kitman --help` has the command, with this subcommand or with a name of the reader's own in its place. */
const inUsage = (command: string, subcommand: string | undefined) =>
  new RegExp(
    `kitman ${command}${subcommand === undefined ? '\\b' : `(?: (?:[a-z-]+\\|)*${subcommand}\\b| \\[?"?<)`}`,
    'u'
  ).test(usage)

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
  test('the first fetch runs Kitman, goes on in the web and never asks for kitman init', () => {
    const firstFetch = read(guideFile('start/first-fetch'))
    const [, running = '', inTheWeb = ''] = firstFetch.split('\n## ')

    expect(running).toContain('docker compose up -d')
    expect(inTheWeb).toContain('**Continue with GitHub**')
    expect(firstFetch).not.toContain('kitman init')
  })

  test('the sidebar and the front page list every guide, once', () => {
    const listed = docsGroups.flatMap(group => group.pages.map(page => guideFile(page.path)))
    const front = [...read(guideFile('index')).matchAll(/^- \[[^\]]+\]\(\/docs\/([a-z/-]+)\)/gmu)]
    const underLoops = resolve(docsDir, 'loops/')

    // The Loops' own pages are listed on the page of all Loops.
    const own = webDocs.filter(path => path !== guideFile('index') && dirname(path) !== underLoops)

    expect(listed.filter(path => dirname(path) !== underLoops).toSorted()).toEqual(own.toSorted())
    expect(front.map(([, path = '']) => guideFile(path))).toEqual(listed)
  })

  test('every kitman command the docs show exists', () => {
    const missing = [...webDocs, ...operatorDocs].flatMap(path =>
      shownCommands(path).filter(line => {
        const [, command = '', next] = line.split(/\s+/u)

        return !inUsage(command, next !== undefined && /^[a-z][a-z-]*$/u.test(next) ? next : undefined)
      })
    )

    expect(missing).toEqual([])
  })

  test('links between the web docs and their heading anchors resolve', () => {
    const broken = webDocs.flatMap(path =>
      [...read(path).matchAll(/\]\((?!https?:)([^)\s]*)\)/gu)].flatMap(([link, target = '']) => {
        const guide = /^(?:\/docs\/(?<page>[a-z/-]+))?(?:#(?<anchor>[a-z0-9-]+))?$/u.exec(target)?.groups
        const { page, anchor } = guide ?? {}

        return guide === undefined || unresolved(page === undefined ? path : guideFile(page), anchor)
          ? [`${path}: ${link}`]
          : []
      })
    )

    expect(broken).toEqual([])
  })

  test('a guide that moved leads to one that exists', () => {
    const stillThere = [...movedGuides].flatMap(([from, to]) =>
      existsSync(guideFile(from)) || !existsSync(guideFile(to)) ? [from] : []
    )

    expect(stillThere).toEqual([])
  })

  test('relative links in the operator docs and their heading anchors resolve', () => {
    const broken = operatorDocs.flatMap(path =>
      [...read(path).matchAll(/\]\((?!https?:|\/|#)([^)#\s]+)(?:#([^)\s]+))?\)/gu)].flatMap(
        ([link, file = '', anchor]) => (unresolved(resolve(dirname(path), file), anchor) ? [`${path}: ${link}`] : [])
      )
    )

    expect(broken).toEqual([])
  })

  test('every block of a guide is closed, with a blank line on both sides of its markers', () => {
    const wrong = webDocs.flatMap(path => {
      let fenced = false
      let open = 0

      const lines = read(path).split('\n')

      const stray = lines.flatMap((line, index) => {
        if (line.startsWith('```')) fenced = !fenced

        const marker = /^\s*(?:> )?(?:::(?<block>[a-z-]*)|#[a-z]+)$/u.exec(line)

        if (fenced || marker === null) return []

        if (marker.groups?.block !== undefined) open += marker.groups.block === '' ? -1 : 1

        return line === line.trim() && !line.startsWith('>') && lines[index - 1] === '' && !lines[index + 1]
          ? []
          : [`${path}:${index + 1}`]
      })

      return open === 0 ? stray : [...stray, `${path}: a block is open`]
    })

    expect(wrong).toEqual([])
  })

  test('a step shown in several ways has all three', () => {
    const uneven = webDocs.flatMap(path =>
      [...read(path).matchAll(/^::ways\n([\s\S]*?)^::$/gmu)].flatMap(([, block = '']) => {
        const shown = [...block.matchAll(/^#([a-z]+)$/gmu)].map(([, way]) => way)

        return shown.join() === 'web,terminal,agent' ? [] : [`${path}: ${shown.join()}`]
      })
    )

    expect(uneven).toEqual([])
  })
})

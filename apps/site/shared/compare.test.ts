import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  conductorRows,
  leaveVibe,
  pickConductor,
  pickKitman,
  stayWithVibe,
  vibeSources,
  vibeStory,
  vibeWords
} from './compare'

const theirs = (host: string) => (source: string) => {
  const url = new URL(source)

  return url.protocol === 'https:' && `${url.hostname}${url.pathname}`.startsWith(host)
}

const docs = fileURLToPath(new URL('../../web/content', import.meta.url))

const isGuide = (path: string) => existsSync(`${docs}${path}.md`) || existsSync(`${docs}${path}/index.md`)

describe('what we say about others', () => {
  it('sources every claim about Conductor from Conductor', () => {
    const claims = [...conductorRows.flatMap(({ other }) => other), ...pickConductor]

    expect(claims.filter(({ source }) => !theirs('www.conductor.build')(source))).toEqual([])
  })

  it('sources every claim about Vibe Kanban from Vibe Kanban', () => {
    const sources = [
      ...[...vibeStory, ...stayWithVibe, ...vibeWords].map(({ source }) => source),
      ...Object.values(vibeSources)
    ]

    expect(
      sources.filter(source => !theirs('vibekanban.com')(source) && !theirs('github.com/BloopAI/vibe-kanban')(source))
    ).toEqual([])
  })
})

describe('what we say about Kitman', () => {
  it('links to a guide that exists', () => {
    const links = [...conductorRows.map(({ kitman }) => kitman), ...pickKitman, ...leaveVibe, ...vibeWords]
    const missing = links.flatMap(({ to }) => (to === '/pricing' || isGuide(to) ? [] : [to]))

    expect(missing).toEqual([])
  })
})

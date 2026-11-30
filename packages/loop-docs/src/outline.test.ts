import * as BunServices from '@effect/platform-bun/BunServices'
import { readOutlines } from '@kitman-sh/sdk/build'
import type { LoopOutline, OutlineNode } from '@kitman/core/loop-outline'
import { expect, setDefaultTimeout, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import path from 'node:path'

// Reading the outlines takes a while on a busy machine.
setDefaultTimeout(60_000)

const nodesIn = (outline: LoopOutline): readonly OutlineNode[] =>
  outline.flatMap(node => {
    switch (node.kind) {
      case 'step':
        return [node, ...nodesIn(node.outline ?? [])]
      case 'branch':
        return [node, ...nodesIn(node.nodes ?? []), ...node.paths.flatMap(way => nodesIn(way.nodes))]
      case 'all':
      case 'first':
        return [node, ...node.paths.flatMap(way => nodesIn(way.nodes))]
      case 'repeat':
      case 'many':
        return [node, ...nodesIn(node.nodes)]
      default:
        return [node]
    }
  })

test("the Fix Loop's outline holds what the guide says it does", async () => {
  const outlines = await Effect.runPromise(
    readOutlines(path.resolve(import.meta.dirname, '../examples')).pipe(Effect.provide(BunServices.layer))
  )

  const nodes = nodesIn(outlines.get('fix') ?? [])

  expect(nodes.flatMap(node => (node.kind === 'step' ? [node.names.join()] : []))).toEqual([
    'fixed',
    'fix',
    'checked',
    'checks'
  ])
  expect(nodes.flatMap(node => (node.kind === 'end' ? [node.statuses?.join() ?? node.failure] : []))).toEqual([
    'CannotFix',
    'Fixed',
    'ChecksFailed',
    'Passed',
    'fixed',
    'not_fixed',
    'red'
  ])
  expect(
    nodes.flatMap(node => (node.kind === 'branch' && node.on === 'failure' ? node.paths.map(way => way.label) : []))
  ).toEqual(['CannotFix', 'ChecksFailed'])
})

import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { settleCheckout } from '@kitman/agent-runtime/checkout-git'
import { runCommand } from '@kitman/agent-runtime/command'
import { environmentShell } from '@kitman/agent-runtime/environment-shell'
import { GiB } from '@kitman/agent-runtime/environment/engine'
import { stepCheckout, stepCheckoutIn } from '@kitman/agent-runtime/environment/step-checkout'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import { agentStepsOn, agentWork, runsInShell, submitsOutput } from './agent-steps.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

const completed = Exit.succeed(expect.objectContaining({ status: 'completed' }))

realEngineTests(it => {
  it.effect(
    'has the agent settle a base sync that conflicts, in a merge that is open in the Environment too',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: { 'greeting.txt': 'hello\n' } })
        yield* origin.git('checkout', '--quiet', 'other')
        yield* origin.write({ 'greeting.txt': 'hi\n', 'merged.txt': 'theirs\n' })
        yield* origin.git('add', '--all')
        yield* origin.git('commit', '--quiet', '-m', 'another greeting')
        const target = yield* origin.git('rev-parse', 'HEAD')

        const { outcome, toolOutputs } = yield* run(agentWork(origin, { mergeTarget: 'other' }), {
          calls: [
            runsInShell('git status --short; cat .git/MERGE_HEAD; cat greeting.txt'),
            runsInShell('echo "hello and hi" >greeting.txt'),
            submitsOutput
          ],
          answersMerged: true
        })

        expect(toolOutputs[0]).toContain('AA greeting.txt')
        expect(toolOutputs[0]).toContain('A  merged.txt')
        expect(toolOutputs[0]).toContain(target)
        expect(toolOutputs[0]).toContain('<<<<<<<')
        expect(outcome).toEqual(completed)
        expect(yield* origin.git('show', 'worked:greeting.txt')).toBe('hello and hi')
        expect(yield* origin.git('show', 'worked:merged.txt')).toBe('theirs')
        expect(yield* origin.git('rev-parse', 'worked^1', 'worked^2')).toBe(`${origin.feature}\n${target}`)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'has the agent settle a revert that conflicts, which is open in the Environment too',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run } = yield* agentStepsOn

        const origin = yield* checkedOrigin({ main: {}, feature: { 'greeting.txt': 'hey\n' } })

        const greeted = (greeting: string) =>
          Effect.gen(function* () {
            yield* origin.write({ 'greeting.txt': greeting })
            yield* origin.git('commit', '--quiet', '--all', '-m', 'another greeting')

            return yield* origin.git('rev-parse', 'HEAD')
          })

        yield* origin.git('checkout', '--quiet', '-b', 'change')
        const head = yield* greeted('hello\n')
        yield* origin.git('checkout', '--quiet', 'feature')
        yield* origin.git('merge', '--quiet', '--no-ff', '-m', 'Merge change', 'change')
        const revision = yield* origin.git('rev-parse', 'HEAD')
        const later = yield* greeted('hi\n')

        const { outcome, toolOutputs } = yield* run(
          agentWork(origin, {
            baseRevision: later,
            applyChange: { revision, head, revert: true }
          }),
          {
            calls: [runsInShell('git status'), runsInShell('echo "hey and hi" >greeting.txt'), submitsOutput],
            answersMerged: true
          }
        )

        expect(toolOutputs[0]).toContain('You are currently reverting commit')
        expect(toolOutputs[0]).toContain('both modified:   greeting.txt')
        expect(outcome).toEqual(completed)
        expect(yield* origin.git('show', 'worked:greeting.txt')).toBe('hey and hi')
        expect(yield* origin.git('rev-parse', 'worked^')).toBe(later)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    "starts a Step from the repository's snapshot, at its own commit and with what a setup installed there",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const fs = yield* FileSystem.FileSystem
        const { run, engine, image, runnerId, files, directory } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: { '.gitignore': 'installed\n' }, feature: {} })
        const base = `${directory}/base`
        yield* runCommand('git', ['clone', '--quiet', '--branch', 'main', origin.url, base])
        yield* settleCheckout(base)

        const { id } = yield* Effect.acquireRelease(
          engine.create({
            runnerId,
            work: { kind: 'other' },
            image,
            cpus: 2,
            memory: GiB.make(2),
            network: { allowed: [], blocked: [] }
          }),
          environment => Effect.orDie(engine.remove(environment.id))
        )

        yield* engine.start(id)
        const shell = environmentShell(engine)
        yield* stepCheckoutIn(engine, shell, id, base).bring()
        yield* shell.own(id, 'echo ready >"$1/installed"; rm -rf "$1.change"', stepCheckout)
        yield* fs.makeDirectory(files.snapshots, { recursive: true })
        const file = `${files.snapshots}/${runnerId}`
        yield* engine.save(id, file)
        yield* engine.remove(id)

        let used = 0

        const { outcome, toolOutputs } = yield* run(agentWork(origin), {
          calls: [runsInShell('git rev-parse HEAD; cat installed feature.txt; echo done >worked.txt'), submitsOutput],
          using: {
            snapshots: repoBindingId => ({
              find: ({ cpus, memory }) =>
                Effect.succeed(
                  repoBindingId === 'repo-1' && cpus === 2 && memory === 2
                    ? { file, directory: files.snapshots, revision: origin.main, lfsObjects: [] }
                    : undefined
                ),
              refused: (_snapshot, _like, reason) => Effect.die(reason),
              unusable: (_snapshot, _like, reason) => Effect.die(reason),
              used: () => Effect.sync(() => void (used += 1)),
              withCheckout: true
            })
          }
        })

        expect(toolOutputs[0]).toBe(encodeUnknownJsonStringSync(`${origin.feature}\nready\nnew`))
        expect(outcome).toEqual(completed)
        expect(used).toBe(1)
        expect(yield* origin.changed('worked')).toEqual(['A\tworked.txt'])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})

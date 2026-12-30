import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { engineRunningHere, kitmanTestImage } from '../check-engine.test-support'
import { gitAt, settleCheckout } from '../checkout-git'
import { runCommand } from '../command'
import { environmentShell } from '../environment-shell'
import { GiB } from './engine'
import { stepCheckout, stepCheckoutIn } from './step-checkout'

// The scripts are written for the GNU tools of an Environment.
describe.skipIf(process.platform !== 'linux')('the files of an agent for a checkpoint', () => {
  it.live('are read past what git cannot hold, and without a link that leads out through one of the repository', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { engine } = yield* engineRunningHere()
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-step-checkout-' })
      const worktree = `${root}/runs/worktree`
      const origin = `${root}/origin`

      const git = (...args: readonly string[]) =>
        runCommand('git', ['-C', origin, '-c', 'user.name=A', '-c', 'user.email=a@example.test', ...args])

      yield* runCommand('git', ['init', '--quiet', '--initial-branch=main', origin])
      yield* fs.writeFileString(`${origin}/kept.txt`, 'before\n')
      yield* fs.writeFileString(`${origin}/piped.txt`, 'a file\n')
      yield* fs.makeDirectory(`${origin}/docs`)
      yield* fs.writeFileString(`${origin}/docs/a.md`, 'a\n')
      yield* fs.symlink('/etc', `${origin}/vendor`)
      yield* git('add', '--all')
      yield* git('commit', '--quiet', '-m', 'first')
      yield* runCommand('git', ['clone', '--quiet', origin, worktree])
      yield* settleCheckout(worktree)

      const { id } = yield* engine.create({
        runnerId: 'runner-1',
        work: { kind: 'agent', runId: 'run-1', workUnitId: 'attempt-1', repoBindingId: undefined },
        image: kitmanTestImage,
        cpus: 1,
        memory: GiB.make(1)
      })

      yield* engine.start(id)

      const shell = environmentShell(engine)
      const { treeNow } = yield* stepCheckoutIn(engine, shell, id, worktree).bring()

      yield* shell.own(
        id,
        'cd "$1"; echo after >kept.txt; rm piped.txt; mkfifo piped.txt; ln -s vendor/passwd out; rm -r docs; ln -s /data docs',
        stepCheckout
      )

      const changed = yield* gitAt(worktree)('diff', '--name-status', '--no-renames', 'HEAD', yield* treeNow)

      expect(changed.trim().split('\n')).toEqual(['M\tkept.txt', 'D\tpiped.txt'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

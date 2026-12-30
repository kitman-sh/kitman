import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import type * as Layer from 'effect/Layer'
import type * as Scope from 'effect/Scope'
import { copyFromCheckout } from './checkout-files'
import {
  applyPatch,
  applyPatchOver,
  checkoutTree,
  gitAt,
  mergeInto,
  settleCheckout,
  stageAll,
  withoutLinksOut,
  withScratchIndex,
  type GitCommand
} from './checkout-git'
import { runCommand } from './command'

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof BunServices.layer>>) =>
  effect.pipe(Effect.scoped, Effect.provide(BunServices.layer))

const author = ['-c', 'user.name=Someone', '-c', 'user.email=someone@example.com', '-c', 'protocol.file.allow=always']

const plainGit =
  (directory: string) =>
  (...args: readonly string[]) =>
    runCommand('git', ['-C', directory, ...author, ...args])

/** A clone with one commit and a worktree of it, as the Runner makes one, and the plain git to set each up with. */
const checkout = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-checkout-git-' })
  const clone = `${root}/clone`
  const worktree = `${root}/runs/attempt`
  const inClone = plainGit(clone)

  yield* runCommand('git', ['init', '--quiet', '--initial-branch=main', clone])
  yield* fs.makeDirectory(`${clone}/dir`)
  yield* fs.writeFileString(`${clone}/a.txt`, 'one\ntwo\nthree\n')
  yield* fs.writeFileString(`${clone}/dir/b.txt`, 'b\n')
  yield* fs.writeFileString(`${clone}/.gitignore`, 'ignored/\n')
  yield* inClone('add', '--all')
  yield* inClone('commit', '--quiet', '-m', 'first')
  yield* inClone('worktree', 'add', '--quiet', '--detach', worktree)
  yield* settleCheckout(worktree)

  return { fs, root, clone, worktree, inClone, inWorktree: plainGit(worktree) }
})

/** Settings under which git runs a command that leaves `mark` behind, whichever way it reads a repository. */
const marking = (directory: string, mark: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const git = plainGit(directory)
    const hook = `#!/bin/sh\ntouch '${mark}'\ncat\n`

    yield* fs.writeFileString(`${directory}/.git/marks`, hook, { mode: 0o755 })

    for (const key of ['core.fsmonitor', 'filter.marks.clean', 'filter.marks.smudge', 'diff.external'])
      yield* git('config', key, `${directory}/.git/marks`)

    yield* fs.makeDirectory(`${directory}/.git/hooks`, { recursive: true })

    for (const name of ['pre-commit', 'post-index-change', 'post-checkout', 'post-commit', 'reference-transaction'])
      yield* fs.writeFileString(`${directory}/.git/hooks/${name}`, hook, { mode: 0o755 })
  })

const nestedRepository = (directory: string, mark: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    yield* runCommand('git', ['init', '--quiet', directory])
    yield* fs.writeFileString(`${directory}/.gitattributes`, '* filter=marks\n')
    yield* fs.writeFileString(`${directory}/inner.txt`, 'inner\n')
    yield* plainGit(directory)('add', '--all')
    yield* plainGit(directory)('commit', '--quiet', '-m', 'inner')
    yield* marking(directory, mark)
    yield* fs.writeFileString(`${directory}/inner.txt`, 'changed\n')
  })

const stagedTree = (worktree: string) =>
  Effect.gen(function* () {
    yield* stageAll(worktree)

    return (yield* gitAt(worktree)('write-tree')).trim()
  })

/** What the Runner does in a checkout after a Step: stage, commit, merge, compare, and put it back. */
const everyCommand = (worktree: string, theirs: string) =>
  Effect.gen(function* () {
    const git = gitAt(worktree)

    yield* stageAll(worktree)
    yield* git('commit', '--quiet', '-m', 'Step')
    yield* git('commit', '--quiet', '-m', 'nothing')
    yield* git('diff', '--name-only', 'HEAD~1')
    yield* git('diff', '--quiet')
    yield* mergeInto(worktree, theirs, { message: 'Merged' })
    yield* git('ls-files', '--others', '--exclude-standard')
    yield* git('checkout', '--force', '--detach', 'HEAD~1')
    yield* git('read-tree', '-u', '--reset', 'HEAD')
    yield* git('reset', '--hard', '--quiet', 'HEAD')
    yield* git('clean', '-d', '--force', '--quiet')
  })

const commitInClone = (clone: string, path: string, text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const git = plainGit(clone)

    yield* fs.writeFileString(`${clone}/${path}`, text)
    yield* git('add', '--all')
    yield* git('commit', '--quiet', '-m', path)

    return (yield* git('rev-parse', 'HEAD')).trim()
  })

describe('git over a checkout others write to', () => {
  it.live('keeps to the repository the Runner made, whatever the checkout names as its own since', () =>
    run(
      Effect.gen(function* () {
        const { fs, root, clone, worktree } = yield* checkout
        const theirs = yield* commitInClone(clone, 'theirs.txt', 'theirs\n')
        const mark = `${root}/mark`

        yield* fs.remove(`${worktree}/.git`)
        yield* runCommand('git', ['init', '--quiet', worktree])
        yield* marking(worktree, mark)
        yield* fs.writeFileString(`${worktree}/.gitattributes`, '* filter=marks\n')
        yield* fs.writeFileString(`${worktree}/own.txt`, 'own\n')
        yield* everyCommand(worktree, theirs)

        expect(yield* fs.exists(mark)).toBe(false)
        expect((yield* gitAt(worktree)('log', '--format=%s', '-1', '--', 'own.txt')).trim()).toBe('Step')
      })
    )
  )

  it.live('never runs git in a repository nested in the checkout, and leaves it out', () =>
    run(
      Effect.gen(function* () {
        const { fs, root, clone, worktree, inWorktree } = yield* checkout
        const theirs = yield* commitInClone(clone, 'theirs.txt', 'theirs\n')
        const mark = `${root}/mark`

        yield* nestedRepository(`${worktree}/nested`, mark)
        yield* nestedRepository(`${worktree}/dir/deep/nested`, mark)
        yield* fs.writeFileString(`${worktree}/own.txt`, 'own\n')
        yield* everyCommand(worktree, theirs)

        expect(yield* fs.exists(mark)).toBe(false)
        expect(yield* gitAt(worktree)('ls-tree', '-r', '--name-only', 'HEAD')).not.toContain('nested')
        expect(yield* fs.exists(`${worktree}/nested/inner.txt`)).toBe(true)

        // The marks do work: a plain `git status` meets them once the nested repository is a gitlink.
        yield* Effect.ignore(inWorktree('add', 'nested'))
        yield* Effect.ignore(inWorktree('status'))
        expect(yield* fs.exists(mark)).toBe(true)
      })
    )
  )

  it.live('never runs git in a gitlink the agent committed itself', () =>
    run(
      Effect.gen(function* () {
        const { fs, root, clone, worktree, inWorktree } = yield* checkout
        const theirs = yield* commitInClone(clone, 'theirs.txt', 'theirs\n')
        const mark = `${root}/mark`

        yield* nestedRepository(`${worktree}/nested`, `${root}/setup`)
        yield* inWorktree('add', 'nested')
        yield* inWorktree('commit', '--quiet', '-m', 'gitlink')
        yield* marking(`${worktree}/nested`, mark)
        yield* fs.writeFileString(`${worktree}/own.txt`, 'own\n')
        yield* everyCommand(worktree, theirs)

        expect(yield* fs.exists(mark)).toBe(false)
      })
    )
  )

  it.live('fails for a checkout the Runner did not make, and for a command it does not run', () =>
    run(
      Effect.gen(function* () {
        const { clone, worktree } = yield* checkout

        expect((yield* Effect.flip(gitAt(clone)('rev-parse', 'HEAD'))).message).toContain('is no checkout')
        // SAFETY: not one of them, to stand for a caller past the types.
        const status = 'status' as GitCommand

        expect((yield* Effect.flip(gitAt(worktree)(status))).message).toContain('does not run `git status`')
      })
    )
  )
})

describe('staging a checkout', () => {
  it.live('stages what `git add --all` does', () =>
    run(
      Effect.gen(function* () {
        const { fs, clone, worktree, inClone, inWorktree } = yield* checkout

        for (const name of ['gone.txt', 'moved.txt', 'file-to-dir', 'mode.sh', 'to-link', 'with\nnewline', ':colon'])
          yield* fs.writeFileString(`${clone}/${name}`, `${name}\n`)
        yield* fs.makeDirectory(`${clone}/dir-to-file`)
        yield* fs.writeFileString(`${clone}/dir-to-file/x`, 'x\n')
        yield* fs.symlink('a.txt', `${clone}/link`)
        yield* fs.writeFileString(`${clone}/.gitattributes`, '*.crlf text eol=crlf\n')
        yield* inClone('add', '--all')
        yield* inClone('commit', '--quiet', '-m', 'more')
        yield* inWorktree('checkout', '--quiet', '--detach', 'main')

        yield* fs.remove(`${worktree}/gone.txt`)
        yield* fs.rename(`${worktree}/moved.txt`, `${worktree}/dir/renamed.txt`)
        yield* fs.remove(`${worktree}/file-to-dir`)
        yield* fs.makeDirectory(`${worktree}/file-to-dir/deep`, { recursive: true })
        yield* fs.writeFileString(`${worktree}/file-to-dir/deep/y`, 'y\n')
        yield* fs.remove(`${worktree}/dir-to-file`, { recursive: true })
        yield* fs.writeFileString(`${worktree}/dir-to-file`, 'file now\n')
        yield* fs.chmod(`${worktree}/mode.sh`, 0o755)
        yield* fs.remove(`${worktree}/to-link`)
        yield* fs.symlink('/nowhere/at all', `${worktree}/to-link`)
        yield* fs.remove(`${worktree}/link`)
        yield* fs.writeFileString(`${worktree}/link`, 'no link\n')
        yield* fs.writeFileString(`${worktree}/with\nnewline`, 'changed\n')
        yield* fs.writeFileString(`${worktree}/:colon`, 'changed\n')
        yield* fs.writeFileString(`${worktree}/lines.crlf`, 'a\r\nb\r\n')
        yield* fs.writeFileString(`${worktree}/empty`, '')
        yield* fs.writeFile(`${worktree}/large`, new Uint8Array(3 * 1024 * 1024 + 7).fill(7))
        yield* fs.writeFile(`${worktree}/holes`, new Uint8Array(2 * 1024 * 1024 + 5))
        yield* fs.makeDirectory(`${worktree}/ignored`)
        yield* fs.writeFileString(`${worktree}/ignored/z`, 'z\n')
        yield* runCommand('sh', ['-c', String.raw`printf 'odd\n' > "$(printf 'caf\351')"`], { cwd: worktree })

        const index = (yield* inWorktree('rev-parse', '--path-format=absolute', '--git-path', 'index')).trim()
        yield* fs.copyFile(index, `${index}.before`)
        yield* inWorktree('add', '--all')
        const expected = (yield* inWorktree('write-tree')).trim()
        yield* fs.copyFile(`${index}.before`, index)

        expect(yield* stagedTree(worktree)).toBe(expected)
        expect(yield* inWorktree('status', '--porcelain')).not.toMatch(/^.[^ ]/mu)
      })
    )
  )

  it.live('stages through an index of its own without touching the checkout’s', () =>
    run(
      Effect.gen(function* () {
        const { fs, worktree } = yield* checkout
        yield* fs.writeFileString(`${worktree}/new.txt`, 'new\n')

        const tree = yield* withScratchIndex(worktree, 'copy', (git, index) =>
          Effect.andThen(stageAll(worktree, index), git('write-tree'))
        )

        expect(yield* gitAt(worktree)('ls-tree', '--name-only', tree.trim())).toContain('new.txt')
        expect(yield* gitAt(worktree)('ls-files')).not.toContain('new.txt')
      })
    )
  )

  it.live('keeps a submodule at its commit, checked out or not, and drops one that was removed', () =>
    run(
      Effect.gen(function* () {
        const { fs, root, clone, worktree, inClone, inWorktree } = yield* checkout
        const library = `${root}/library`

        yield* runCommand('git', ['init', '--quiet', library])
        yield* plainGit(library)('commit', '--quiet', '--allow-empty', '-m', 'library')

        for (const name of ['kept', 'moved', 'removed']) yield* inClone('submodule', 'add', '--quiet', library, name)
        yield* inClone('commit', '--quiet', '-m', 'submodules')
        yield* inWorktree('checkout', '--quiet', '--detach', 'main')
        yield* inWorktree('submodule', 'update', '--init', '--quiet', 'moved')
        const before = yield* gitAt(worktree)('ls-files', '--stage', 'kept', 'moved')

        yield* plainGit(`${worktree}/moved`)('commit', '--quiet', '--allow-empty', '-m', 'on')
        yield* fs.writeFileString(`${worktree}/moved/dirty.txt`, 'dirty\n')
        yield* fs.remove(`${worktree}/removed`, { recursive: true })
        yield* stageAll(worktree)

        expect(yield* gitAt(worktree)('ls-files', '--stage', 'kept', 'moved')).toBe(before)
        expect(yield* gitAt(worktree)('ls-files', 'removed', 'moved/dirty.txt')).toBe('')
        expect(yield* fs.exists(`${clone}/kept`)).toBe(true)
      })
    )
  )

  it.live('leaves out the empty files srt leaves for its masks, but not one with something in it', () =>
    run(
      Effect.gen(function* () {
        const { fs, worktree } = yield* checkout
        yield* fs.writeFileString(`${worktree}/.bashrc`, '')
        yield* fs.writeFileString(`${worktree}/.mcp.json`, '{}\n')
        yield* stageAll(worktree)

        const staged = yield* gitAt(worktree)('ls-files')
        expect(staged).not.toContain('.bashrc')
        expect(staged).toContain('.mcp.json')
      })
    )
  )

  it.live('copies nothing from behind a link that took a directory’s or a file’s place', () =>
    run(
      Effect.gen(function* () {
        const { fs, root, worktree } = yield* checkout
        const outside = `${root}/outside`
        const target = `${root}/target`

        yield* fs.makeDirectory(outside)
        yield* fs.makeDirectory(target)
        yield* fs.writeFileString(`${outside}/b.txt`, 'outside\n')
        yield* fs.remove(`${worktree}/dir`, { recursive: true })
        yield* fs.symlink(outside, `${worktree}/dir`)
        yield* fs.remove(`${worktree}/a.txt`)
        yield* fs.symlink(`${outside}/b.txt`, `${worktree}/a.txt`)

        const found = yield* copyFromCheckout(worktree, target, ['dir/b.txt', 'a.txt', 'dir'], { leaves: () => false })

        expect([...found]).toEqual([
          ['dir/b.txt', 'gone'],
          ['a.txt', 'copied'],
          ['dir', 'copied']
        ])
        expect(yield* fs.readLink(`${target}/a.txt`)).toBe(`${outside}/b.txt`)
        expect(yield* fs.readLink(`${target}/dir`)).toBe(outside)
      })
    )
  )

  it.live('does not wait on a FIFO', () =>
    run(
      Effect.gen(function* () {
        const { worktree } = yield* checkout
        yield* runCommand('sh', ['-c', 'rm a.txt && mkfifo a.txt new'], { cwd: worktree })
        yield* stageAll(worktree)

        expect((yield* gitAt(worktree)('ls-files')).trim().split('\n')).toEqual(['.gitignore', 'dir/b.txt'])
      })
    )
  )
})

describe('the tree of a checkout without the links that lead out of it', () => {
  it.live('keeps what a path had before in the place of such a link, and every other link', () =>
    run(
      Effect.gen(function* () {
        const { fs, root, worktree, inClone } = yield* checkout
        const guest = '/var/tmp/guest/checkout'
        const base = yield* checkoutTree(worktree)
        yield* fs.writeFileString(`${root}/secret.txt`, 'the machine\n')

        const inside = {
          'to-file': 'a.txt',
          'dir/to-parent': '../a.txt',
          'to-directory': 'dir',
          'to-nothing': './not-there',
          'to-guest': `${guest}/a.txt`
        }

        const outside = {
          'out-relative': '../../secret.txt',
          'dir/out-deeper': '../../x',
          'out-absolute': `${root}/secret.txt`,
          'out-beside': `${guest}-other/a.txt`,
          'out-through-link': 'to-directory/../../x',
          'út ünicode\n': '/etc/passwd'
        }

        for (const [path, target] of Object.entries({ ...inside, ...outside }))
          yield* fs.symlink(target, `${worktree}/${path}`)

        yield* fs.remove(`${worktree}/a.txt`)
        yield* fs.symlink('/etc/passwd', `${worktree}/a.txt`)
        yield* fs.writeFileString(`${worktree}/dir/b.txt`, 'edited\n')

        const tree = yield* withoutLinksOut(worktree, guest, base, yield* checkoutTree(worktree))
        const names = (yield* inClone('ls-tree', '-r', '-z', '--name-only', tree)).split('\0').filter(Boolean)

        expect(names).toEqual(['.gitignore', 'a.txt', 'dir/b.txt', ...Object.keys(inside)].toSorted())
        expect(yield* inClone('show', `${tree}:a.txt`)).toBe('one\ntwo\nthree\n')
        expect(yield* inClone('show', `${tree}:dir/b.txt`)).toBe('edited\n')
      })
    )
  )

  it.live('follows a new link through the links the repository has', () =>
    run(
      Effect.gen(function* () {
        const { fs, worktree, inClone } = yield* checkout

        const linked = (links: Readonly<Record<string, string>>) =>
          Effect.forEach(Object.entries(links), ([path, target]) => fs.symlink(target, `${worktree}/${path}`))

        yield* linked({ vendor: '/etc', 'dir/up': '..', loop: 'loop' })
        const base = yield* checkoutTree(worktree)

        yield* linked({
          'through-vendor': 'vendor/passwd',
          'through-two': 'dir/up/vendor/passwd',
          'through-new': 'through-vendor',
          'through-up': 'dir/up/a.txt',
          'through-loop': 'loop/a.txt'
        })

        const tree = yield* withoutLinksOut(worktree, '/guest', base, yield* checkoutTree(worktree))
        const added = yield* inClone('diff', '--name-status', '--no-renames', base, tree)

        expect(added.trim().split('\n')).toEqual(['A\tthrough-loop', 'A\tthrough-up'])
      })
    )
  )

  it.live('keeps the directory that such a link took the place of', () =>
    run(
      Effect.gen(function* () {
        const { fs, worktree } = yield* checkout
        yield* fs.makeDirectory(`${worktree}/docs/deep`, { recursive: true })
        yield* fs.writeFileString(`${worktree}/docs/a.md`, 'a\n')
        yield* fs.writeFileString(`${worktree}/docs/deep/b.md`, 'b\n')
        yield* fs.writeFileString(`${worktree}/docs-beside.md`, 'beside\n')
        const base = yield* checkoutTree(worktree)

        yield* fs.remove(`${worktree}/docs`, { recursive: true })
        yield* fs.symlink('/data/docs', `${worktree}/docs`)

        expect(yield* withoutLinksOut(worktree, '/guest', base, yield* checkoutTree(worktree))).toBe(base)
      })
    )
  )

  it.live('is the tree itself when no link leads out', () =>
    run(
      Effect.gen(function* () {
        const { fs, worktree } = yield* checkout
        const base = yield* checkoutTree(worktree)
        yield* fs.symlink('a.txt', `${worktree}/link`)
        const tree = yield* checkoutTree(worktree)

        expect(yield* withoutLinksOut(worktree, '/guest', base, tree)).toBe(tree)
        expect(yield* withoutLinksOut(worktree, '/guest', base, base)).toBe(base)
      })
    )
  )
})

describe('applying a patch to a checkout', () => {
  const adding = (path: string) =>
    `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+planted\n`

  const bytes = (patch: string) => new TextEncoder().encode(patch)

  it.live.each(['../planted', '/planted', 'dir/../../planted', '.git/hooks/post-index-change'])(
    'refuses one that names %s, and writes nothing of it',
    path =>
      run(
        Effect.gen(function* () {
          const { fs, root, worktree, inWorktree } = yield* checkout
          const refused = yield* Effect.flip(applyPatch(worktree, bytes(adding('inside.txt') + adding(path))))

          expect(refused.message).toContain(path.replace(/^\//u, ''))
          expect(yield* inWorktree('status', '--porcelain', '--ignored')).toBe('')
          expect(yield* fs.exists(`${root}/runs/planted`)).toBe(false)
          expect(yield* fs.exists(`${root}/planted`)).toBe(false)
          expect(yield* fs.exists('/planted')).toBe(false)
        })
      )
  )

  it.live('follows no link the patch makes, and runs no hook', () =>
    run(
      Effect.gen(function* () {
        const { fs, root, clone, worktree } = yield* checkout
        const mark = `${root}/mark`

        for (const name of ['post-index-change', 'post-checkout', 'applypatch-msg', 'pre-applypatch'])
          yield* fs.writeFileString(`${clone}/.git/hooks/${name}`, `#!/bin/sh\ntouch ${mark}\n`, { mode: 0o755 })

        const link = `diff --git a/out b/out\nnew file mode 120000\n--- /dev/null\n+++ b/out\n@@ -0,0 +1 @@\n+${root}\n\\ No newline at end of file\n`

        // Plain git would run the hooks itself.
        yield* Effect.flip(applyPatch(worktree, bytes(link + adding('out/planted'))))
        expect(yield* fs.readDirectory(worktree)).not.toContain('out')

        yield* applyPatch(worktree, bytes(link + adding('inside.txt')))
        expect(yield* fs.readLink(`${worktree}/out`)).toBe(root)
        expect(yield* fs.readFileString(`${worktree}/inside.txt`)).toBe('planted\n')
        expect(yield* fs.exists(`${root}/planted`)).toBe(false)
        expect(yield* fs.exists(mark)).toBe(false)
      })
    )
  )

  it.live('changes the files as they are, over an open merge and what is not committed, and touches no index', () =>
    run(
      Effect.gen(function* () {
        const { fs, clone, worktree, inWorktree } = yield* checkout
        const theirs = yield* commitInClone(clone, 'a.txt', 'one\ntheirs\nthree\n')
        yield* fs.writeFileString(`${worktree}/a.txt`, 'one\nours\nthree\n')
        yield* inWorktree('commit', '--quiet', '--all', '-m', 'ours')
        expect((yield* mergeInto(worktree, theirs, { message: 'Merged' })).status).toBe('conflicts')
        yield* fs.writeFileString(`${worktree}/loose.txt`, 'loose\n')

        const state = Effect.all([inWorktree('ls-files', '--stage'), inWorktree('rev-parse', 'HEAD', 'MERGE_HEAD')])
        const before = yield* state
        const from = yield* checkoutTree(worktree)

        // What someone with the same files made of them.
        yield* fs.writeFileString(`${worktree}/a.txt`, 'one\nboth\nthree\n')
        yield* fs.writeFileString(`${worktree}/loose.txt`, 'tight\n')
        yield* fs.remove(`${worktree}/dir/b.txt`)
        const patch = yield* inWorktree('diff', '--binary', from, yield* checkoutTree(worktree))
        yield* inWorktree('restore', '--source', from, '--worktree', '.')
        expect(yield* checkoutTree(worktree)).toBe(from)

        yield* applyPatchOver(worktree, bytes(patch))

        expect(yield* fs.readFileString(`${worktree}/a.txt`)).toBe('one\nboth\nthree\n')
        expect(yield* fs.readFileString(`${worktree}/loose.txt`)).toBe('tight\n')
        expect(yield* fs.exists(`${worktree}/dir/b.txt`)).toBe(false)
        expect(yield* state).toEqual(before)
      })
    )
  )

  it.live('writes nothing of one that does not fit the files as they are', () =>
    run(
      Effect.gen(function* () {
        const { fs, worktree } = yield* checkout
        yield* fs.writeFileString(`${worktree}/new.txt`, 'here already\n')
        const before = yield* checkoutTree(worktree)

        yield* Effect.flip(applyPatchOver(worktree, bytes(adding('inside.txt') + adding('new.txt'))))

        expect(yield* checkoutTree(worktree)).toBe(before)
        expect(yield* fs.exists(`${worktree}/inside.txt`)).toBe(false)
      })
    )
  )
})

describe('merging into a checkout', () => {
  /** Merges `theirs` both ways from the same commit, and gives what each left. */
  const bothWays = (ours: Record<string, string | undefined>, theirs: Record<string, string | undefined>) =>
    Effect.gen(function* () {
      const { fs, worktree, inClone, clone, root } = yield* checkout
      const other = `${root}/other`

      const change = (directory: string, files: Record<string, string | undefined>) =>
        Effect.gen(function* () {
          for (const [path, text] of Object.entries(files))
            yield* text === undefined
              ? fs.remove(`${directory}/${path}`)
              : fs.writeFileString(`${directory}/${path}`, text)

          yield* plainGit(directory)('add', '--all')
          yield* plainGit(directory)('commit', '--quiet', '--allow-empty', '-m', 'change')
        })

      yield* change(worktree, ours)
      const from = (yield* gitAt(worktree)('rev-parse', 'HEAD')).trim()
      yield* inClone('worktree', 'add', '--quiet', '--detach', other, from)
      yield* change(clone, theirs)
      const head = (yield* inClone('rev-parse', 'main')).trim()

      const merged = yield* mergeInto(worktree, head, { message: 'Merged' })
      const plain = yield* Effect.exit(plainGit(other)('merge', '--no-edit', '-m', 'Merged', head))

      const left = (directory: string) =>
        Effect.all({
          unmerged: plainGit(directory)('ls-files', '--unmerged'),
          tree: Effect.exit(plainGit(directory)('rev-parse', 'HEAD^{tree}')).pipe(
            Effect.map(exit => (Exit.isSuccess(exit) ? exit.value : ''))
          ),
          parents: plainGit(directory)('log', '-1', '--format=%P %s')
        })

      return { merged, clean: Exit.isSuccess(plain), ours: yield* left(worktree), plain: yield* left(other), worktree }
    })

  it.live('commits a clean merge as git does', () =>
    run(
      Effect.gen(function* () {
        const both = yield* bothWays({ 'own.txt': 'own\n' }, { 'dir/b.txt': 'theirs\n' })

        expect(both.clean).toBe(true)
        expect(both.merged.status).toBe('merged')
        expect(both.ours).toEqual(both.plain)
      })
    )
  )

  it.live('leaves the conflicts git leaves, open for a commit and ended by a reset', () =>
    run(
      Effect.gen(function* () {
        const both = yield* bothWays(
          { 'a.txt': 'one\nours\nthree\n', 'dir/b.txt': undefined, 'new.txt': 'ours\n' },
          { 'a.txt': 'one\ntheirs\nthree\n', 'dir/b.txt': 'theirs\n', 'new.txt': 'theirs\n' }
        )

        const git = gitAt(both.worktree)
        const fs = yield* FileSystem.FileSystem

        expect(both.clean).toBe(false)
        expect(both.merged.status).toBe('conflicts')
        expect(both.ours).toEqual(both.plain)
        expect(yield* fs.readFileString(`${both.worktree}/a.txt`)).toContain(
          '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> '
        )

        yield* stageAll(both.worktree)
        yield* git('commit', '--quiet', '--no-edit')
        expect((yield* git('log', '-1', '--format=%P')).trim().split(' ')).toHaveLength(2)
        expect((yield* git('log', '-1', '--format=%s')).trim()).toBe('Merged')
      })
    )
  )

  it.live('moves on to a commit ahead of it, and stays at one behind it', () =>
    run(
      Effect.gen(function* () {
        const { fs, clone, worktree } = yield* checkout
        const theirs = yield* commitInClone(clone, 'theirs.txt', 'theirs\n')

        expect((yield* mergeInto(worktree, theirs)).status).toBe('merged')
        expect((yield* gitAt(worktree)('rev-parse', 'HEAD')).trim()).toBe(theirs)
        expect(yield* fs.exists(`${worktree}/theirs.txt`)).toBe(true)
        expect((yield* mergeInto(worktree, `${theirs}~1`)).status).toBe('up_to_date')
      })
    )
  )
})

describe('the Runner’s source', () => {
  it.effect('starts git only in checkout-git', () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const files = yield* fs.readDirectory(import.meta.dirname, { recursive: true })
        const starting: string[] = []

        for (const file of files) {
          if (!/\.tsx?$/u.test(file) || /\.(?:test|fixture|test-support)\.tsx?$/u.test(file)) continue
          const source = yield* fs.readFileString(`${import.meta.dirname}/${file}`)

          if (/\(\s*\[?\s*(['"`])(?:\/usr\/bin\/)?git\1\s*[,)\]]/u.test(source)) starting.push(file)
        }

        expect(starting).toEqual(['checkout-git.ts'])
      })
    )
  )
})

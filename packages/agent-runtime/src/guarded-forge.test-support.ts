import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { runCommand } from './command'

export const workflow = '.github/workflows/images.yml'

/** Has the origin refuse, as GitHub does, a push of commits new to it that change a workflow file, but while `granted`. */
export const refusesWorkflows = Effect.fnUntraced(function* (origin: string) {
  const fs = yield* FileSystem.FileSystem
  const git = (...args: string[]) => Effect.map(runCommand('git', ['-C', origin, ...args]), out => out.trim())
  const directory = yield* git('rev-parse', '--absolute-git-dir')
  const hook = `${directory}/hooks/update`

  yield* fs.makeDirectory(`${directory}/hooks`, { recursive: true })
  yield* fs.writeFileString(
    hook,
    `#!/bin/sh
[ -e "${directory}/granted" ] && exit 0
for commit in $(git rev-list "$3" --not --all 2>/dev/null); do
  file=$(git diff-tree -r -m --root --no-commit-id --name-only "$commit" -- .github/workflows | head -n 1)
  if [ -n "$file" ]; then
    printf 'refusing to allow a GitHub App to create or update workflow \\140%s\\140 without \\140workflows\\140 permission\\n' "$file" >&2
    exit 1
  fi
done
`
  )
  yield* fs.chmod(hook, 0o755)
  yield* git('config', 'core.hooksPath', `${directory}/hooks`)

  const granted = fs.writeFileString(`${directory}/granted`, '')

  return {
    git,
    granted,
    /** Runs `effect` as someone whose pushes the origin takes. */
    asAPerson: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        granted,
        () => effect,
        () => Effect.orDie(fs.remove(`${directory}/granted`))
      )
  }
})

/** Fetches the commit held at `ref` into a new clone of the origin, as its Question tells a person to. */
export const fetchedByAPerson = Effect.fnUntraced(function* (origin: string, ref: string) {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-person-' })
  const clone = `${directory}/clone`

  const git = (...args: string[]) =>
    Effect.map(
      runCommand('git', ['-C', clone, '-c', 'user.name=Else', '-c', 'user.email=else@example.test', ...args]),
      out => out.trim()
    )

  yield* runCommand('git', ['clone', '--quiet', origin, clone])
  yield* git('fetch', '--quiet', 'origin', ref)
  yield* runCommand('sh', ['-c', 'cd "$0" && git show FETCH_HEAD:kitman-work.bundle > ../kitman-work.bundle', clone])
  yield* git('fetch', '--quiet', '../kitman-work.bundle', ref)

  return { clone, git }
})

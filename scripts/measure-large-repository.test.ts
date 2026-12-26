import { afterAll, beforeAll, expect, test } from 'bun:test'
import { changeFiles } from './measure-large-repository'

const bash = (script: string, ...args: string[]) => {
  const { exitCode, stdout, stderr } = Bun.spawnSync(['bash', '-e', '-o', 'pipefail', '-c', script, 'bash', ...args], {
    env: { PATH: Bun.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  })

  return { exitCode, stdout: stdout.toString().trim(), stderr: stderr.toString() }
}

let directory = ''

beforeAll(() => {
  directory = bash('mktemp -d').stdout
})

afterAll(() => {
  bash('rm -rf "$1"', directory)
})

// Long, so that awk writes the names in several parts, as it does for a very large repository.
const longName = `a name ${'x'.repeat(200)}`

/** The files it changes or adds in a repository whose index alone has `count` files of `mode`. */
const changedOf = (name: string, mode: string, count: number) => {
  const repository = `${directory}/${name}`

  const made = bash(
    `git init -q "$1"
cd "$1"
blob=$(git hash-object -w --stdin </dev/null)
seq -w "$3" | awk -v entry="$2 $blob" -v name="$4" '{ print entry "\\t" $1 " " name }' | git update-index --index-info`,
    repository,
    mode,
    String(count),
    longName
  )

  expect(made).toMatchObject({ exitCode: 0, stderr: '' })
  expect(bash(`cd "$1"; ${changeFiles}`, repository)).toMatchObject({ exitCode: 0, stderr: '' })

  return bash('cd "$1"; ls | sed "s/^kitman-new-.*/new/" | sort', repository).stdout.split('\n')
}

test('changes 20 files of a repository with many more, and adds two', () => {
  const changed = Array.from({ length: 20 }, (_, at) => `${String(at * 4001 + 7).padStart(6, '0')} ${longName}`)

  expect(changedOf('large', '100644', 200_000)).toEqual([...changed, 'new', 'new'])
}, 60_000)

test('adds two files to a repository with no file it could change', () => {
  expect(changedOf('programs', '100755', 10)).toEqual(['new', 'new'])
})

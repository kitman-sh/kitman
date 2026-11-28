import { afterAll } from '@effect/vitest'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the removal runs in afterAll, outside any Effect
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { join } from 'node:path'

/** Makes directories under the temp directory, removed once the calling test file's tests end. Call it at a file's top level. */
export const temporaryDirectories = () => {
  const made: string[] = []

  afterAll(() => {
    for (const directory of made) rmSync(directory, { recursive: true, force: true })
  })

  return (prefix: string) => {
    const directory = mkdtempSync(join(tmpdir(), prefix))
    made.push(directory)

    return directory
  }
}

import { expect, test } from 'bun:test'
import { aotEntry, withReleaseVersion } from './pack'

test('only the version expression changes in checked SDK sources', () => {
  const source =
    'a(globalThis.KITMAN_CLI_VERSION, "globalThis.KITMAN_CLI_VERSION", x.globalThis.KITMAN_CLI_VERSION, globalThis.KITMAN_CLI_VERSIONS)'

  expect(withReleaseVersion(source, '1.2.3')).toBe(
    'a("1.2.3", "globalThis.KITMAN_CLI_VERSION", x.globalThis.KITMAN_CLI_VERSION, globalThis.KITMAN_CLI_VERSIONS)'
  )
})

test('AOT entries forward runtime defaults including aliases and re-exports', () => {
  expect(aotEntry('// export default foo', './entry.ts')).not.toContain('default')

  for (const source of [
    'export default 1',
    'export { default } from "./foo"',
    'const foo = 1; export { foo as default }'
  ])
    expect(aotEntry(source, './entry.ts')).toContain("export { default } from './entry.ts'")
})

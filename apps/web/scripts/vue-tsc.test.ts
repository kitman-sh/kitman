import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'

const vueTsc = fileURLToPath(new URL('./vue-tsc.cjs', import.meta.url))

const fixtures: string[] = []

afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true })
})

const bun = process.versions.bun ? process.execPath : 'bun'

const run = (command: string, args: readonly string[]) =>
  new Promise<{ readonly status: number | null; readonly output: string }>((resolve, reject) => {
    const child = spawn(command, args, { env: { ...process.env, BUN_BE_BUN: '1' } })
    let output = ''
    child.stdout.on('data', chunk => (output += chunk))
    child.stderr.on('data', chunk => (output += chunk))
    child.on('error', reject)
    child.on('close', status => resolve({ status, output }))
  })

it.each([
  { runtime: 'Bun, as the CI image runs it', command: bun },
  { runtime: 'Node, as a Runner runs it', command: 'node' }
])('reports a type error in a .vue file under $runtime', { timeout: 60_000 }, async ({ command }) => {
  const root = mkdtempSync(join(tmpdir(), 'kitman-vue-tsc-'))
  fixtures.push(root)
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true }, include: ['*.vue'] })
  )
  writeFileSync(join(root, 'Broken.vue'), '<script setup lang="ts">\nconst count: number = "one"\n</script>\n')

  const { status, output } = await run(command, [vueTsc, '-p', join(root, 'tsconfig.json')])

  expect(output).toMatch(/Broken\.vue\(2,7\): error TS2322/)
  expect(status).not.toBe(0)
})

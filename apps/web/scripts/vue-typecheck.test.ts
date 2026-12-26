import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'

const webNodeModules = fileURLToPath(new URL('../node_modules', import.meta.url))

const fixtures: string[] = []

afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true })
})

const bun = process.versions.bun ? process.execPath : 'bun'

const run = (args: readonly string[], cwd: string) =>
  new Promise<{ readonly status: number | null; readonly output: string }>((resolve, reject) => {
    const child = spawn(bun, args, { cwd, env: { ...process.env, BUN_BE_BUN: '1' } })
    let output = ''
    child.stdout.on('data', chunk => (output += chunk))
    child.stderr.on('data', chunk => (output += chunk))
    child.on('error', reject)
    child.on('close', status => resolve({ status, output }))
  })

it('reports script and template type errors in a .vue file via vize content mapper', { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'kitman-vue-typecheck-'))
  fixtures.push(root)
  symlinkSync(webNodeModules, join(root, 'node_modules'), 'dir')
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { strict: true, noEmit: true, skipLibCheck: true },
      contentMappers: [{ package: 'vize', extensions: ['.vue'] }],
      include: ['*.vue']
    })
  )
  writeFileSync(
    join(root, 'Broken.vue'),
    '<script setup lang="ts">\nconst count: number = "one"\n</script>\n<template>\n  <div>{{ missingVar }}</div>\n</template>\n'
  )

  const { status, output } = await run(
    ['check', '--no-script', '--runExternalCode', '-p', join(root, 'tsconfig.json')],
    process.cwd()
  )

  expect(output).toMatch(/Broken\.vue.*TS2322|TS2322[\s\S]*Broken\.vue/s)
  expect(output).toMatch(/Broken\.vue.*TS2339|TS2339[\s\S]*Broken\.vue/s)
  expect(status).not.toBe(0)
})

it('reports template and prop mutation lint errors in a .vue file via vize lint', { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'kitman-vue-lint-'))
  fixtures.push(root)
  const file = join(root, 'BrokenLint.vue')
  writeFileSync(
    file,
    '<script setup lang="ts">\nconst props = defineProps<{ title: string }>()\nprops.title = "x"\n</script>\n<template>\n  <div v-html="props.title" />\n</template>\n'
  )

  const { status, output } = await run(
    ['x', 'vize', 'lint', '-c', 'vize-lint.config.ts', '-q', file],
    fileURLToPath(new URL('..', import.meta.url))
  )

  expect(output).toContain('vue/no-mutating-props')
  expect(output).toContain('vue/no-v-html')
  expect(status).not.toBe(0)
})

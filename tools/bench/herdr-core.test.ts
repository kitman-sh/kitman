import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { herdrCoreInstall } from './herdr-core'

const withInstalledHome = (check: (home: string) => void) => {
  const home = mkdtempSync(join(tmpdir(), 'herdr-core-install-'))

  mkdirSync(join(home, '.local/bin'), { recursive: true })
  writeFileSync(join(home, '.local/bin/herdr-core'), '')

  try {
    check(home)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

test('the herdr-core install fails, and keeps the installed binary, when its installer cannot be downloaded', () =>
  withInstalledHome(home => {
    const install = herdrCoreInstall('file:///nonexistent/install.sh')

    expect(Bun.spawnSync(install, { env: { HOME: home, PATH: '/usr/bin:/bin' } }).exitCode).not.toBe(0)
    expect(existsSync(join(home, '.local/bin/herdr-core'))).toBe(true)
  }))

test('the herdr-core install starts from no installed binary, so the installer never updates and starts a core', () =>
  withInstalledHome(home => {
    const installer = join(home, 'install.sh')

    writeFileSync(installer, 'test ! -e "$HOME/.local/bin/herdr-core"\n')

    expect(
      Bun.spawnSync(herdrCoreInstall(`file://${installer}`), { env: { HOME: home, PATH: '/usr/bin:/bin' } }).exitCode
    ).toBe(0)
  }))

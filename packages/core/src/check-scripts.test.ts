import { describe, expect, test } from 'vitest'
import { encodeJsonStringSync } from './json'
import { checkServices, declaredChecks, installCommand, serviceChecks } from './check-scripts'

const manifest = encodeJsonStringSync({ scripts: { dev: 'vite', lint: 'oxlint', test: 'vitest', typecheck: 'tsc' } })

describe('declaredChecks', () => {
  test("offers the package.json's check scripts, run with the package manager its lockfile names", () => {
    expect(declaredChecks(manifest, ['package.json', 'bun.lock'])).toEqual([
      { name: 'typecheck', command: 'bun run typecheck' },
      { name: 'lint', command: 'bun run lint' },
      { name: 'test', command: 'bun run test' }
    ])
    expect(declaredChecks(manifest, ['pnpm-lock.yaml']).map(check => check.command)).toContain('pnpm run lint')
    expect(declaredChecks(manifest, ['yarn.lock']).map(check => check.command)).toContain('yarn lint')
    expect(declaredChecks(manifest, []).map(check => check.command)).toContain('npm run lint')
  })

  test('offers nothing without a readable package.json or its scripts', () => {
    expect(declaredChecks(undefined, [])).toEqual([])
    expect(declaredChecks('{not json', [])).toEqual([])
    expect(declaredChecks('{"name":"app"}', [])).toEqual([])
  })
})

describe('installCommand', () => {
  test('follows the root lockfile, and leaves a repository without a manifest alone', () => {
    expect(installCommand(['package.json', 'bun.lock'])).toBe('bun install --frozen-lockfile')
    expect(installCommand(['pnpm-lock.yaml'])).toBe('pnpm install --frozen-lockfile')
    expect(installCommand(['yarn.lock'])).toBe('yarn install')
    expect(installCommand(['package-lock.json'])).toBe('npm ci')
    expect(installCommand(['package.json'])).toBe('npm install')
    expect(installCommand(['go.mod'])).toBeUndefined()
  })
})

describe('checkServices', () => {
  test('reads the services a repository declares, none without the file, and nothing it cannot read', () => {
    expect(checkServices(undefined)).toEqual([])
    expect(checkServices('{"services":["postgres","postgres"]}')).toEqual(['postgres'])
    expect(checkServices('{"services":[]}')).toEqual([])
    expect(checkServices('{"services":["redis"]}')).toBeUndefined()
    expect(checkServices('{not json')).toBeUndefined()
  })
})

describe('serviceChecks', () => {
  test('names the checks a repository says use its services, and none when it names none or asks for none', () => {
    expect(serviceChecks('{"services":["postgres"],"checks":["test","test"]}')).toEqual(['test'])
    expect(serviceChecks('{"services":["postgres"]}')).toEqual([])
    expect(serviceChecks('{"services":[],"checks":["test"]}')).toEqual([])
    expect(serviceChecks('{not json')).toEqual([])
    expect(serviceChecks(undefined)).toEqual([])
  })
})

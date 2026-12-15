import { describe, expect, test } from 'vitest'
import { checkRules, checkServices, serviceChecks } from './check-scripts'

describe('checkServices', () => {
  test('reads the services a repository declares, none without the file, and nothing it cannot read', () => {
    expect(checkServices(undefined)).toEqual([])
    expect(checkServices('{"services":["postgres","postgres"]}')).toEqual(['postgres'])
    expect(checkServices('{"services":[]}')).toEqual([])
    expect(checkServices('{"rules":{"test":{"changedCommand":"vitest run --changed"}}}')).toEqual([])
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

describe('checkRules', () => {
  test('reads per-check changedCommand and paths globs from .kitman/checks.json', () => {
    expect(
      checkRules(
        JSON.stringify({
          services: ['postgres'],
          checks: ['test'],
          rules: {
            test: { changedCommand: 'bun run test:affected', paths: ['packages/**', 'apps/**'] },
            lint: { paths: ['**/*.ts'] }
          }
        })
      )
    ).toEqual({
      test: { changedCommand: 'bun run test:affected', paths: ['packages/**', 'apps/**'] },
      lint: { paths: ['**/*.ts'] }
    })

    expect(checkRules(undefined)).toEqual({})
    expect(checkRules('{not json')).toEqual({})
  })
})

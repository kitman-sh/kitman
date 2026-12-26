import { describe, expect, test } from 'vitest'
import { webAddress, webOrigin } from './web-address'

describe('webAddress', () => {
  test.each([
    ['https://kitman.example', 'https://kitman.example/login'],
    ['https://kitman.example/', 'https://kitman.example/login'],
    ['https://kitman.example/app', 'https://kitman.example/app/login'],
    ['https://kitman.example/app/', 'https://kitman.example/app/login'],
    ['/', '/login'],
    ['/app/', '/app/login']
  ])('puts a path below %s', (base, address) => {
    expect(webAddress(base, '/login')).toBe(address)
  })
})

describe('webOrigin', () => {
  test.each([
    ['https://kitman.example/app', 'https://kitman.example'],
    ['http://localhost:3010', 'http://localhost:3010'],
    ['https://*.kitman.example', 'https://*.kitman.example'],
    ['*', '*'],
    ['chrome-extension://abc', 'chrome-extension://abc']
  ])('reads %s as %s', (address, origin) => {
    expect(webOrigin(address)).toBe(origin)
  })
})

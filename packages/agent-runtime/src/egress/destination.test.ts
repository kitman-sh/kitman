import { describe, expect, it } from '@effect/vitest'
import { nameIn } from './destination'
import { clientHello } from './fake-engine.test-support'

const read = (bytes: Buffer | string) => nameIn(Buffer.from(bytes))

const request = (...lines: readonly string[]) => [...lines, '', ''].join('\r\n')

/** 253 characters. */
const longName = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`

describe('nameIn', () => {
  it('reads the server name of a ClientHello, once all of its record is there', () => {
    const hello = clientHello('Registry.Example.com')

    expect(read(hello)).toEqual({ host: 'registry.example.com' })

    for (const length of [0, 1, 4, 5, 40, hello.length - 1]) expect(read(hello.subarray(0, length))).toBe('more')
  })

  it('reads the Host of a request, once all of its head is there, without its port or a final dot', () => {
    const head = request('GET /a HTTP/1.1', 'Accept: */*', 'host:  Example.com.:8080 ')

    expect(read(`${head}body`)).toEqual({ host: 'example.com' })

    for (const length of [1, 3, 4, 20, head.length - 1]) expect(read(head.slice(0, length))).toBe('more')
    expect(read(request('GET http://example.com/a HTTP/1.1', 'Host: example.com'))).toEqual({ host: 'example.com' })
  })

  it('reads the longest name DNS has', () => {
    expect(read(clientHello(longName))).toEqual({ host: longName })
  })

  it('takes one address in every spelling for the same one', () => {
    for (const host of ['10.0.0.4', '10.4', '0x0a.0.0.4', '167772164'])
      expect([host, read(request('GET / HTTP/1.1', `Host: ${host}`))]).toEqual([host, { host: '10.0.0.4' }])
  })

  it.each([
    ['a ClientHello without a server name', clientHello()],
    ['a ClientHello with a name longer than DNS allows', clientHello(`${longName}d`)],
    ['a TLS record that is no ClientHello', Buffer.from([0x16, 3, 1, 0, 2, 2, 0])],
    ['a TLS record longer than TLS allows', Buffer.from([0x16, 3, 1, 0xff, 0xff])],
    ['another protocol', 'SSH-2.0-OpenSSH_10.0\r\n'],
    ['bytes of no protocol', Buffer.from([0, 1, 2])],
    ['an endless method', 'A'.repeat(100)],
    ['an endless head', `GET / HTTP/1.1\r\nX: ${'a'.repeat(20_000)}`],
    ['HTTP/2 without TLS', 'PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n'],
    ['a request without a Host', request('GET / HTTP/1.0')],
    ['an empty Host', request('GET / HTTP/1.1', 'Host:')],
    ['a Host that is no name', request('GET / HTTP/1.1', 'Host: a"b\u0007.example')],
    ['an IPv6 address', request('GET / HTTP/1.1', 'Host: [::1]')],
    // Below, a server could take another name than the one read here.
    ['two Hosts', request('GET / HTTP/1.1', 'Host: a.example', 'Host: b.example')],
    ['a target for another host', request('GET http://b.example/ HTTP/1.1', 'Host: a.example')],
    ['a tunnel to another host', request('CONNECT b.example:443 HTTP/1.1', 'Host: a.example')],
    ['a space before a colon', request('GET / HTTP/1.1', 'Host : b.example', 'Host: a.example')],
    ['a folded line', request('GET / HTTP/1.1', 'Host: a.example', ' b.example')],
    ['a bare line feed', request('GET / HTTP/1.1', 'X: a\nHost: b.example', 'Host: a.example')]
  ])('finds no name in %s', (_, bytes) => {
    expect(read(bytes)).toBe('none')
  })
})

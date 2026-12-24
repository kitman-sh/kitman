import { expect, it } from 'vitest'
import { scannedPart, scanTar } from './tar'

const entry = (
  path: string,
  type: string,
  link = '',
  body = '',
  size: string | Uint8Array = Buffer.byteLength(body).toString(8)
) => {
  const block = Buffer.alloc(body ? 1024 : 512)
  block.write(path)
  block.set(Buffer.from(size), 124)
  block.write(type, 156)
  block.write(link, 157)
  block.write(body, 512)

  return block
}

it('reads GNU long names, pax paths and link targets without treating file data as headers', () => {
  const path = 'package/' + 'a'.repeat(110)

  const tar = Buffer.concat([
    entry('long', 'L', '', path),
    entry('short', '0', '', 'abc'),
    entry('pax', 'x', '', '21 path=package/link\n21 linkpath=../other\n'),
    entry('short', '2', 'ignored'),
    entry('package/copy', '1', 'package/file')
  ])

  expect(scanTar(tar)).toEqual([
    { start: 0, end: 2048, path, type: '0', size: 3, link: '' },
    { start: 2048, end: 3584, path: 'package/link', type: '2', size: 0, link: '../other' },
    { start: 3584, end: 4096, path: 'package/copy', type: '1', size: 0, link: 'package/file' }
  ])
})

const withChecksum = (block: Buffer) => {
  block.fill(' ', 148, 156)
  const sum = block.subarray(0, 512).reduce((total, byte) => total + byte, 0)
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)

  return block
}

it('ignores a global pax header, as Bun.Archive does', () => {
  const tar = Buffer.concat([
    entry('global', 'g', '', '18 linkpath=../..\n'),
    entry('package/link', '2', 'file'),
    entry('package/file', '0', '', 'abc')
  ])

  expect(scanTar(tar)?.map(({ path, link }) => [path, link])).toEqual([
    ['package/link', 'file'],
    ['package/file', '']
  ])
})

it('rejects a malformed pax record or pax size', () => {
  for (const records of [
    '99 path=short\n',
    'path=x\n',
    '+11 path=a\n',
    '0xb path=a\n',
    '11 size=-1\n',
    '13 size=9999\n'
  ])
    expect(scanTar(Buffer.concat([entry('pax', 'x', '', records), entry('file', '0')]))).toBeUndefined()
})

it('rejects invalid sizes and entries extending beyond the archive', () => {
  for (const size of ['-1', '1.5', '1000']) expect(scanTar(entry('file', '0', '', '', size))).toBeUndefined()
})

it('rejects an invalid header size even where a pax size replaces it', () => {
  for (const type of ['0', '1', '2', '5'])
    for (const [size, accepted] of [
      ['0', true],
      ['-1000', false],
      ['77777777', false]
    ] as const) {
      const tar = Buffer.concat([entry('pax', 'x', '', '10 size=0\n'), entry('file', type, 'target', '', size)])

      expect(scanTar(tar) !== undefined).toBe(accepted)
    }
})

it('reads a binary size, and rejects a negative one or one past the end', () => {
  const binary = (first: number, last: number) => Uint8Array.of(first, ...new Uint8Array(10), last)

  expect(scanTar(entry('file', '0', '', 'abcdef', binary(0x80, 6)))).toMatchObject([{ path: 'file', size: 6 }])
  expect(scanTar(entry('file', '0', '', 'abcdef', binary(0xff, 6)))).toBeUndefined()
  expect(
    scanTar(entry('file', '0', '', 'abcdef', Uint8Array.of(0x80, ...new Uint8Array(11).fill(0xff))))
  ).toBeUndefined()
})

it('accepts a checksum that adds signed bytes', () => {
  const signed = withChecksum(entry('é', '0'))
  const stated = Number.parseInt(signed.toString('latin1', 148, 154), 8)
  const highBytes = Buffer.from('é').length
  signed.write((stated - highBytes * 256).toString(8).padStart(6, '0'), 148)

  expect(scanTar(signed, { verifyChecksums: true })).toMatchObject([{ path: 'é' }])
})

it('rejects a header that does not match its checksum only when asked to verify it', () => {
  const sound = [withChecksum(entry('a', '0', '', 'é')), withChecksum(entry('é', '2', 'a'))]

  const corrupt = withChecksum(entry('b', '1', 'a'))
  corrupt.write('c')

  expect(scanTar(Buffer.concat(sound), { verifyChecksums: true })).toHaveLength(2)

  for (const damaged of [corrupt, entry('unstated', '0')]) {
    const tar = Buffer.concat([...sound, damaged])

    expect(scanTar(tar, { verifyChecksums: true })).toBeUndefined()
    expect(scanTar(tar)).toHaveLength(3)
  }
})

it('stops at the first zero block and leaves what follows out of the scanned part', () => {
  const first = entry('a', '0', '', 'abc')
  const tar = new Uint8Array(Buffer.concat([first, Buffer.alloc(512), entry('b', '0')]))
  const entries = scanTar(tar) ?? []

  expect(entries.map(({ path }) => path)).toEqual(['a'])
  expect(scannedPart(tar, entries)).toEqual(new Uint8Array(first))
  expect(scannedPart(tar, [])).toHaveLength(0)
})

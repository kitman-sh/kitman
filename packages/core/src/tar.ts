export type TarEntry = {
  readonly path: string
  readonly type: string
  readonly size: number
  /** Where a symlink or hardlink points. */
  readonly link: string
  /** The entry's bytes in the archive, from its first metadata header to the end of its padded body. */
  readonly start: number
  readonly end: number
}

const blockSize = 512

const decoder = new TextDecoder()

const text = (bytes: Uint8Array) => decoder.decode(bytes).replace(/\0.*$/su, '')

/** A pax header's `<length> <key>=<value>\n` records; undefined when one is malformed. */
const paxRecords = (body: Uint8Array) => {
  const records = new Map<string, string>()

  for (let start = 0; start < body.length;) {
    const space = body.indexOf(0x20, start)

    if (space < 0) return undefined
    const length = wholeNumber(text(body.subarray(start, space)), /^\d+$/u, 10)

    if (length === undefined) return undefined
    const end = start + length

    if (end <= space || end > body.length || body[end - 1] !== 0x0a) return undefined
    const record = text(body.subarray(space + 1, end - 1))
    const equals = record.indexOf('=')

    if (equals < 1) return undefined
    records.set(record.slice(0, equals), record.slice(equals + 1))
    start = end
  }

  return records
}

const wholeNumber = (value: string, digits: RegExp, radix: number) => {
  const number = digits.test(value) ? Number.parseInt(value, radix) : Number.NaN

  return Number.isSafeInteger(number) ? number : undefined
}

/** A header's size field: octal digits, or GNU's big-endian binary form, which its first byte marks with 0x80. */
const headerSize = (field: Uint8Array) => {
  if (field[0] !== 0x80) return wholeNumber(text(field).trim() || '0', /^[0-7]+$/u, 8)
  const size = field.subarray(1).reduce((total, byte) => total * 256 + byte, 0)

  return Number.isSafeInteger(size) ? size : undefined
}

const checksumStart = 148

const checksumEnd = 156

/** Whether a header's bytes, its checksum field counted as spaces, add up to its checksum; old tars add signed bytes. */
const isIntact = (header: Uint8Array) => {
  const stated = wholeNumber(text(header.subarray(checksumStart, checksumEnd)).trim(), /^[0-7]+$/u, 8)

  const sumOf = (valueOf: (byte: number) => number) =>
    header.reduce(
      (total, byte, index) => total + (index >= checksumStart && index < checksumEnd ? 0x20 : valueOf(byte)),
      0
    )

  return stated === sumOf(byte => byte) || stated === sumOf(byte => (byte < 0x80 ? byte : byte - 0x100))
}

/**
 * The entries of a decompressed tar, with pax and GNU long names applied, read without their bodies; undefined when a
 * pax header is malformed or a size is not a whole number of bytes, is negative or runs past the end. With
 * `verifyChecksums`, also undefined when a header does not match its checksum, which Bun.Archive skips silently.
 */
export const scanTar = (
  tar: Uint8Array,
  { verifyChecksums = false }: { readonly verifyChecksums?: boolean } = {}
): readonly TarEntry[] | undefined => {
  const entries: TarEntry[] = []
  const overrides = new Map<string, string>()
  let start = 0

  for (let offset = 0; offset + blockSize <= tar.length;) {
    const header = tar.subarray(offset, offset + blockSize)

    if (header.every(byte => byte === 0)) break

    if (verifyChecksums && !isIntact(header)) return undefined

    const type = String.fromCharCode(header[156] ?? 0)
    const isMetadata = ['x', 'g', 'L', 'K'].includes(type)
    const paxSize = isMetadata ? undefined : overrides.get('size')

    const bodyStart = offset + blockSize
    const statedSize = headerSize(header.subarray(124, 136))
    const size = paxSize === undefined ? statedSize : wholeNumber(paxSize, /^\d+$/u, 10)

    // A pax size replaces the header's, but does not excuse an invalid one.
    if (statedSize === undefined || size === undefined || bodyStart + Math.max(statedSize, size) > tar.length)
      return undefined

    const body = tar.subarray(bodyStart, bodyStart + size)
    offset = bodyStart + Math.ceil(size / blockSize) * blockSize

    if (type === 'x') {
      const records = paxRecords(body)

      if (records === undefined) return undefined

      for (const [key, value] of records) overrides.set(key, value)
    } else if (type === 'L') overrides.set('path', text(body))
    else if (type === 'K') overrides.set('linkpath', text(body))
    // Bun.Archive ignores global pax headers ('g'), so the scan does too.
    else if (!isMetadata) {
      const prefix = text(header.subarray(345, 500))
      const name = text(header.subarray(0, 100))

      entries.push({
        path: overrides.get('path') ?? (prefix === '' ? name : `${prefix}/${name}`),
        type,
        size,
        link: overrides.get('linkpath') ?? text(header.subarray(157, 257)),
        start,
        end: offset
      })
      start = offset
      overrides.clear()
    }
  }

  return entries
}

/** The part of `tar` that holds `entries`: Bun.Archive would read on past the zero block that ends an archive. */
export const scannedPart = (tar: Uint8Array<ArrayBuffer>, entries: readonly TarEntry[]) =>
  tar.subarray(0, entries.at(-1)?.end ?? 0)

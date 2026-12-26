import { Resvg } from '@resvg/resvg-js'
import { $ } from 'bun'
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { iconFiles, logoFiles } from '../src/logo'

const root = path.resolve(import.meta.dirname, '../../..')

const png = (svg: string, width: number) => new Resvg(svg, { fitTo: { mode: 'width', value: width } }).render().asPng()

/** Raw pixels, for the desktop app's tray, which draws the count into them. */
const rgba = (svg: string, width: number) =>
  Buffer.from(new Resvg(svg, { fitTo: { mode: 'width', value: width } }).render().pixels)

/** An .ico file: a directory of the PNGs, then the PNGs. */
const ico = (svg: string, sizes: readonly number[]) => {
  const images = sizes.map(size => ({ size, data: png(svg, size) }))
  const directory = Buffer.alloc(6 + 16 * images.length)
  let offset = directory.length

  directory.writeUInt16LE(1, 2)
  directory.writeUInt16LE(images.length, 4)

  images.forEach(({ size, data }, index) => {
    const entry = 6 + 16 * index

    directory.writeUInt8(size, entry)
    directory.writeUInt8(size, entry + 1)
    directory.writeUInt16LE(1, entry + 4)
    directory.writeUInt16LE(32, entry + 6)
    directory.writeUInt32LE(data.length, entry + 8)
    directory.writeUInt32LE(offset, entry + 12)
    offset += data.length
  })

  return Buffer.concat([directory, ...images.map(({ data }) => data)])
}

const icon = png(logoFiles['kitman-icon'], 1024)

const tab = ico(iconFiles.tab, [16, 32, 48])

const files = {
  ...Object.fromEntries(
    Object.entries(logoFiles).flatMap(([name, svg]) => [
      [`logos/${name}.svg`, svg],
      [`apps/site/public/brand/${name}.svg`, svg]
    ])
  ),
  'logos/kitman-icon.png': icon,
  'apps/site/public/brand/kitman-icon.png': icon,
  'apps/site/public/favicon.svg': iconFiles.tab,
  'apps/site/public/favicon.ico': tab,
  'apps/site/public/apple-touch-icon.png': png(iconFiles.square, 180),
  'apps/web/public/favicon.svg': iconFiles.tab,
  'apps/web/public/favicon-needs-you.svg': iconFiles.tabNeedsYou,
  'apps/web/public/favicon.ico': tab,
  'apps/web/public/icons/kitman-180.png': png(iconFiles.square, 180),
  'apps/web/public/icons/kitman-192.png': png(logoFiles['kitman-icon'], 192),
  'apps/web/public/icons/kitman-512.png': png(logoFiles['kitman-icon'], 512),
  'apps/web/public/icons/kitman-maskable-512.png': png(iconFiles.maskable, 512),
  'apps/web/public/icons/kitman-badge-96.png': png(iconFiles.badge, 96),
  'apps/desktop/icons/tray-32.rgba': rgba(iconFiles.tab, 32)
}

for (const [file, content] of Object.entries(files)) {
  const target = path.join(root, file)

  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, content)
}

const logos = path.join(root, 'logos')

const zipped = [...Object.keys(logoFiles).map(name => `${name}.svg`), 'kitman-icon.png']

// A zip keeps its files' dates, so one fixed date makes the same logos the same zip.
const date = new Date('2026-12-26T12:00:00Z')

for (const file of zipped) utimesSync(path.join(logos, file), date, date)

const zip = path.join(root, 'apps/site/public/brand/kitman-brand.zip')

rmSync(zip, { force: true })

await $`zip -q -X ${zip} ${zipped}`.cwd(logos).env({ ...process.env, TZ: 'UTC' })

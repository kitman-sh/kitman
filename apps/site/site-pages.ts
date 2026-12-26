import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const folder = fileURLToPath(new URL('./app/pages', import.meta.url))

/** The path of every page with an address of its own, read from the files. The guides are in one dynamic page. */
export const sitePages = readdirSync(folder, { recursive: true, encoding: 'utf8' })
  .flatMap(file =>
    file.endsWith('.vue') && !file.includes('[')
      ? [
          `/${file
            .replaceAll('\\', '/')
            .replace(/\.vue$/u, '')
            .replace(/(?:^|\/)index$/u, '')}`
        ]
      : []
  )
  .toSorted()

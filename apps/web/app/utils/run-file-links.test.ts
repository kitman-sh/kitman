import { describe, expect, test } from 'vitest'
import { runFileLinks } from './run-file-links'

const minute = 60_000

describe('Run File links', () => {
  const issuing = () => {
    const asked: string[] = []
    let issued = 0

    const request = async (ids: readonly string[], use: 'view' | 'download') => {
      asked.push(`${use}:${ids.join(',')}`)
      issued += 1

      return ids.map(id => ({
        id,
        url: `https://storage.test/${id}?n=${issued}`,
        expiresAt: new Date(15 * minute * issued).toISOString()
      }))
    }

    return { asked, request }
  }

  test('reuses a view link until it is about to expire, then asks urls for a new one', async () => {
    const { asked, request } = issuing()
    let now = 0
    const links = runFileLinks(request, () => now)

    expect(await links.view('rf_1')).toBe('https://storage.test/rf_1?n=1')
    now = 10 * minute
    expect(await links.view('rf_1')).toBe('https://storage.test/rf_1?n=1')
    now = 15 * minute
    expect(await links.view('rf_1')).toBe('https://storage.test/rf_1?n=2')
    expect(asked).toEqual(['view:rf_1', 'view:rf_1'])
  })

  test('asks for a new link when storage refused the one it holds', async () => {
    const { request } = issuing()
    const links = runFileLinks(request, () => 0)

    await links.view('rf_1')

    expect(await links.view('rf_1', { renew: true })).toBe('https://storage.test/rf_1?n=2')
  })

  test('issues a fresh download link each time', async () => {
    const { asked, request } = issuing()
    const links = runFileLinks(request, () => 0)

    await links.download('rf_1')
    await links.download('rf_1')

    expect(asked).toEqual(['download:rf_1', 'download:rf_1'])
  })

  test("asks once for every file's link a page is about to show, then reuses each", async () => {
    const { asked, request } = issuing()
    const links = runFileLinks(request, () => 0)

    await links.view('rf_1')
    await links.prefetch(['rf_1', 'rf_2', 'rf_3'])

    expect(await Promise.all([links.view('rf_2'), links.view('rf_3')])).toEqual([
      'https://storage.test/rf_2?n=2',
      'https://storage.test/rf_3?n=2'
    ])
    expect(asked).toEqual(['view:rf_1', 'view:rf_2,rf_3'])
  })
})

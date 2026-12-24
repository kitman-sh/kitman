const qualities = (header: string | null | undefined) => {
  const values = new Map<string, number>()

  for (const entry of (header ?? '').split(',')) {
    const [coding, ...parameters] = entry.split(';').map(part => part.trim().toLowerCase())

    if (!coding) continue

    const quality = parameters.find(parameter => parameter.startsWith('q='))
    const q = quality === undefined ? 1 : Number(quality.slice(2))
    const name = coding === 'x-gzip' ? 'gzip' : coding

    values.set(name, Math.max(values.get(name) ?? 0, q > 0 && q <= 1 ? q : 0))
  }

  return values
}

/** Offer codings in server preference order to break ties. */
export const negotiateEncoding = <Coding extends string>(
  header: string | null | undefined,
  offered: readonly Coding[]
): Coding | undefined => {
  const values = qualities(header)
  let best: Coding | undefined
  let highest = 0

  for (const coding of offered) {
    const q = values.get(coding) ?? values.get('*') ?? 0

    if (q > highest) {
      best = coding
      highest = q
    }
  }

  return best
}

/** Whether an Accept-Encoding header lists gzip (or x-gzip) with a quality above zero. */
export const acceptsGzip = (header: string | null | undefined) => (qualities(header).get('gzip') ?? 0) > 0

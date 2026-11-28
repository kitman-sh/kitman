/** Whether an Accept-Encoding header lists gzip (or x-gzip) with a quality above zero. */
export const acceptsGzip = (header: string | null | undefined) =>
  (header ?? '').split(',').some(entry => {
    const [coding, ...parameters] = entry.split(';').map(part => part.trim().toLowerCase())

    if (coding !== 'gzip' && coding !== 'x-gzip') return false

    const quality = parameters.find(parameter => parameter.startsWith('q='))

    return quality === undefined || Number(quality.slice(2)) > 0
  })

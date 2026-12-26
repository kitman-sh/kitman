type AddressSource = { requestIP: (request: Request) => { address: string } | null }

/** The address a request is from, for limits per client. */
export type ClientOf = (request: Request, server: AddressSource | null) => string

/**
 * Our own proxy adds the last `X-Forwarded-For` hop. Any other header may be the client's own invention, so `header`
 * counts only where KITMAN_CLIENT_ADDRESS_HEADER says the proxy always sets it.
 */
export const clientAddress =
  (header?: string): ClientOf =>
  (request, server) => {
    const named = header === undefined ? undefined : request.headers.get(header)?.trim()

    return (
      named ||
      request.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() ||
      server?.requestIP(request)?.address ||
      'unknown'
    )
  }

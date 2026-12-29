import { createMitmCA, disposeMitmCASync, generateCa } from '@anthropic-ai/sandbox-runtime/dist/sandbox/mitm-ca.js'
import { mintLeafCert } from '@anthropic-ai/sandbox-runtime/dist/sandbox/mitm-leaf.js'

/** An authority of a test's own, by the name its certificates give their issuer. */
export const testAuthority = (cn: string) => generateCa({ cn })

/** What a TLS server for `host` shows, signed by the authority of `certPem` and `keyPem`. */
export const signedFor = ({ certPem, keyPem }: { readonly certPem: string; readonly keyPem: string }, host: string) => {
  const authority = createMitmCA({ caCertPem: certPem, caKeyPem: keyPem })
  const leaf = mintLeafCert(authority, host)
  disposeMitmCASync(authority)

  return { cert: leaf.certPem, key: leaf.keyPem }
}

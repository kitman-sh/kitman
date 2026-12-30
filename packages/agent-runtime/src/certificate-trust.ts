import { CA_TRUST_VARS } from '@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js'

/**
 * The variables that have the common languages and tools trust the certificates in the file `bundle`, in place of those
 * they bring: srt's own list, so every sandbox sets the same. Java reads none.
 */
export const certificateVariables = (bundle: string): Readonly<Record<string, string>> =>
  Object.fromEntries(CA_TRUST_VARS.map(name => [name, bundle]))

/** Where the common Linux systems keep the certificates they trust, in one file. */
export const systemBundles = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/ca-bundle.pem',
  '/etc/ssl/cert.pem'
] as const

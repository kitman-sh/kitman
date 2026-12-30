import type { MountedLogin } from '../runner-logins'
import { claudeSubscriptionVariable } from '../env'

/** Outside the checkout, the config directory and the home, which are what is copied out of an Environment. */
export const guestLogin = '/opt/kitman-login' as const

/** Reads the token of the login's file $1 into this process alone, which then becomes the Harness. */
const withToken = `token=$(sed -n 's/.*"token":"\\([^"]*\\)".*/\\1/p' "$1")
if [ -z "$token" ]; then echo "The Runner's Claude login could not be read." >&2; exit 1; fi
shift
export ${claudeSubscriptionVariable}="$token"
unset token
exec "$@"`

/** `argv` signed in with `login`, where Claude Code does not find it by `loginVariables`. */
export const signedInWith = (login: MountedLogin | undefined, argv: readonly string[]): readonly string[] =>
  login?.kind === 'setup_token' ? ['sh', '-c', withToken, 'sh', `${guestLogin}/${login.file}`, ...argv] : argv

/**
 * Has Claude Code keep a normal login, which it renews, in the mounted directory. Its lock is there too, so Environments
 * that share the login renew it once. A link to the file would do neither, as a renewal replaces it.
 */
export const loginVariables = (login: MountedLogin | undefined): Readonly<Record<string, string>> =>
  login?.kind === 'normal' ? { CLAUDE_SECURESTORAGE_CONFIG_DIR: guestLogin } : {}

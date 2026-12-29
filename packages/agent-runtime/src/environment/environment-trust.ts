import { systemBundles } from '../certificate-trust'

/** Names an Environment's system store, wherever its image has that, once `trustCertificate` ran there. */
export const environmentBundle = '/etc/kitman/trust.pem'

const certificateName = 'kitman-runner'

/** The directories from which the common systems make their stores. */
const anchorDirectories = [
  '/usr/local/share/ca-certificates',
  '/etc/pki/ca-trust/source/anchors',
  '/etc/pki/trust/anchors',
  '/etc/ca-certificates/trust-source/anchors'
]

/** Puts the certificate $1 into the system store. */
const trustInSystem = `for anchors in ${anchorDirectories.join(' ')}; do
  if [ -d "$anchors" ]; then printf '%s\\n' "$1" >"$anchors/${certificateName}.crt"; fi
done
for update in update-ca-certificates update-ca-trust; do
  if command -v "$update" >/dev/null; then "$update" >/dev/null 2>&1 || :; fi
done
# Its second line holds its serial number.
line=$(printf '%s\\n' "$1" | sed -n 2p)
store=
for bundle in ${systemBundles.join(' ')}; do
  [ -s "$bundle" ] || continue
  grep -qxF -- "$line" "$bundle" || printf '\\n%s\\n' "$1" >>"$bundle"
  store=\${store:-$bundle}
done
[ -n "$store" ] || { echo 'its image has no CA store' >&2; exit 1; }
mkdir -p "${environmentBundle.slice(0, environmentBundle.lastIndexOf('/'))}"
ln -sfn "$store" ${environmentBundle}`

/** Puts the certificate $1 into the store of each Java of the image, and prints why for one that does not take it. */
const trustInJava = `java=$(readlink -f "$(command -v java || :)" 2>/dev/null || :)
seen=' '
for home in "\${JAVA_HOME:-/usr/lib/jvm/default-java}" "\${java%/bin/java}" /usr/lib/jvm/* /usr/java/* /usr/local/* /opt/* /opt/*/*; do
  for keystore in "$home/lib/security/cacerts" "$home/jre/lib/security/cacerts"; do
    [ -s "$keystore" ] || continue
    real=$(readlink -f "$keystore")
    case "$seen" in *" $real "*) continue ;; esac
    seen="$seen$real "
    keytool=\${keystore%/lib/security/cacerts}/bin/keytool
    [ -x "$keytool" ] || keytool=\${home}/bin/keytool
    given() {
      printf '%s\\n' "$1" | "$keytool" -importcert -noprompt -alias ${certificateName} -keystore "$real" -storepass changeit 2>&1
    }
    if ! refused=$(given "$1"); then
      "$keytool" -delete -alias ${certificateName} -keystore "$real" -storepass changeit >/dev/null 2>&1 || :
      refused=$(given "$1") || echo "$real: $refused"
    fi
  done
done`

/**
 * Has a Docker that was saved in a snapshot read the system store anew, which a daemon does only once. It is ended at
 * once and started as it was, but with `live-restore`: only so do its containers run on.
 */
const restartDocker = `pid=$(cat /run/docker.pid 2>/dev/null || :)
if [ -n "$pid" ] && [ "$(cat "/proc/$pid/comm" 2>/dev/null)" = dockerd ]; then
  started=$(mktemp)
  cat "/proc/$pid/environ" "/proc/$pid/cmdline" >"$started"
  if ! grep -qs live-restore "/proc/$pid/cmdline" /etc/docker/daemon.json; then printf -- '--live-restore\\0' >>"$started"; fi
  kill -KILL "$pid"
  while kill -0 "$pid" 2>/dev/null; do sleep 0.02; done
  rm -f /run/docker.pid /run/docker/containerd/containerd.pid
  exec 3<"$started"
  rm -f "$started"
  (cd / && exec setsid xargs -0 env -i <&3 3<&- >/dev/null 2>&1) &
  exec 3<&-
  if command -v docker >/dev/null; then
    deadline=$(($(date +%s) + 60))
    until refused=$(docker info 2>&1 >/dev/null); do
      [ "$(date +%s)" -lt "$deadline" ] || { echo "its Docker did not start again: $refused" >&2; exit 1; }
      sleep 0.05
    done
  fi
fi`

/**
 * What to execute as root in an Environment for its programs, and the registry client of its Docker, to accept what the
 * authority with `certificate` signed. It prints the Java stores that did not take it.
 */
export const trustCertificate = (certificate: string, { isRestored }: { readonly isRestored: boolean }) => ({
  command: [
    'sh',
    '-c',
    ['set -e', 'umask 022', trustInSystem, trustInJava, ...(isRestored ? [restartDocker] : [])].join('\n'),
    'sh',
    certificate.trim()
  ],
  env: {},
  user: '0'
})

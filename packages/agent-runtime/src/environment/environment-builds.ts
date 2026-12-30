import { environmentBundle } from './environment-trust'

/** Leads to the buildx of an Environment's image, which stays where it leads when its place is taken. */
const imageBuildx = '/etc/kitman/buildx'

/** The build secret that holds an Environment's certificates, which a step of a Dockerfile mounts by this id. */
export const certificateSecret = 'kitman_ca'

/** What a Dockerfile adds to a step whose host shows a certificate of the Runner's authority. */
export const certificateMount = `--mount=type=secret,id=${certificateSecret},target=/etc/ssl/certs/ca-certificates.crt,mode=0444`

const secret = `id=${certificateSecret},src=${environmentBundle}`

/**
 * A `docker-buildx` that starts the one at `imageBuildx` and offers each build the certificates as a secret. It refuses a
 * build argument with a reference, which would stay in the image's history: `bake --print` gives the arguments of a bake
 * or Compose file with every variable filled in.
 */
export const buildxPlugin = (imageBuildx: string) => `#!/bin/sh
# Kitman's: offers each build the secret ${certificateSecret}.
real='${imageBuildx}'

pattern='secret://[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+'
# Prints the name of a build argument, given as NAME=value or by a variable's name, and the reference it holds.
held() {
  case $1 in
    *=*) value=\${1#*=} ;;
    *) value=$(printenv "$1") ;;
  esac
  reference=$(printf '%s\\n' "$value" | grep -oE "$pattern" | head -n 1)
  [ -z "$reference" ] || echo "\${1%%=*} $reference"
}
# Prints the same for each argument in the definition that --print gives.
heldInDefinition() {
  awk -v pattern="$pattern" '
    /^      "args": [{]/ { isArgument = 1; next }
    /^      [}]/ { isArgument = 0 }
    isArgument && match($0, pattern) {
      reference = substr($0, RSTART, RLENGTH)
      sub(/^ *"/, ""); sub(/": .*/, "")
      print $0, reference
    }' | sort -u
}
# Starts the image's buildx with the words of $1 after the subcommand. Ends the shell it runs in.
start() {
  added=$1; shift
  at=0
  for word do
    shift; set -- "$@" "$word"
    at=$((at + 1))
    if [ "$at" = "$commandAt" ]; then set -f; set -- "$@" $added; set +f; fi
  done
  exec "$real" "$@"
}
printDefinition() {
  added="$1 --print"; shift
  if [ -n "$fromInput" ]; then
    printf '%s\\n' "$input" | start "$added" "$@"
  else
    start "$added" "$@" </dev/null
  fi 2>&1
}

# The subcommand is the first word that is neither a flag, a flag's value, buildx itself nor a debugger of builds.
command= commandAt=0 skip= last= refused= fromInput= isList=
for word do
  [ -n "$command" ] || commandAt=$((commandAt + 1))
  if [ -n "$skip" ]; then skip=; continue; fi
  case $command in
    '')
      case $word in
        --config|--context|-c|--host|-H|--log-level|-l|--tlscacert|--tlscert|--tlskey|--builder) skip=1 ;;
        --invoke|--on|--progress|--root|--server-config) skip=1 ;;
        -*|buildx|debug|dap) ;;
        build|b) command=build ;;
        bake|f) command=bake ;;
        *) command=other ;;
      esac ;;
    build)
      case $last/$word in
        --build-arg/*) refused="$refused $(held "$word")" ;;
        */--build-arg=*) refused="$refused $(held "\${word#--build-arg=}")" ;;
      esac ;;
    bake)
      case $last/$word in
        -f/-|--file/-|*/-f-|*/-f=-|*/--file=-) fromInput=1 ;;
        */--list|*/--list=*|*/--list-*) isList=1 ;;
      esac ;;
  esac
  last=$word
done
case $command$isList in
  build) offer='--secret ${secret}' ;;
  bake) offer='--set *.secrets+=${secret}' ;;
  *) exec "$real" "$@" ;;
esac

if [ "$command" = bake ]; then
  [ -z "$fromInput" ] || input=$(cat)
  # A buildx before 0.22.0 has no +=, and without it the secret would take the place of the project's own.
  definition=$(printDefinition "$offer" "$@") || {
    definition=$(printDefinition '' "$@") || { code=$?; printf '%s\\n' "$definition" >&2; exit "$code"; }
    offer=
    echo "Kitman: this image's buildx cannot offer a bake the secret ${certificateSecret}, which takes buildx 0.22.0 or later. A step whose host needs a reference fails on its certificate." >&2
  }
  refused=$(printf '%s\\n' "$definition" | heldInDefinition)
fi

case $refused in *://*)
  set -f; set -- $refused
  while [ $# -gt 0 ]; do
    echo "ERROR: The build argument $1 holds the reference $2, which would stay in the image's history. Kitman refuses it: give the step a build secret instead." >&2
    shift 2
  done
  exit 1 ;;
esac

exec 3<&0
# Told to end before it knows the build, it ends that as soon as it does.
build= ended=
trap 'ended=1; [ -z "$build" ] || kill "$build" 2>/dev/null' HUP INT TERM
if [ -n "$fromInput" ]; then
  printf '%s\\n' "$input" | start "$offer" "$@" 3<&- &
else
  start "$offer" "$@" <&3 3<&- &
fi
build=$!
[ -z "$ended" ] || kill "$build" 2>/dev/null
code=0
wait "$build" || code=$?
while kill -0 "$build" 2>/dev/null; do wait "$build"; code=$?; done
[ "$code" = 0 ] || [ -n "$ended" ] || [ -z "$offer" ] || cat >&2 <<'EOF'
Kitman: if a step failed on a certificate, its host needs the certificate of this Environment. Add this mount to that step of the Dockerfile:
  RUN ${certificateMount} <command>
EOF
exit "$code"`

/** Prints the image's user, and the directory of its Docker settings. */
export const dockerUser = {
  command: ['sh', '-c', 'echo "$(id -u):$(id -g)"; echo "${DOCKER_CONFIG:-$HOME/.docker}"'],
  env: {}
}

/**
 * Puts the plugin $3 before the image's own buildx, which a CLI looks for in the settings $2 of the user $1 first. The
 * shared directory is for a script with other settings.
 */
const installPlugin = `set -e
umask 022
command -v docker >/dev/null || exit 0
own="$2/cli-plugins/docker-buildx"
shared=/usr/local/lib/docker/cli-plugins/docker-buildx
real=
for found in "$own" "$shared" ${imageBuildx} /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/lib/docker/cli-plugins/docker-buildx /usr/libexec/docker/cli-plugins/docker-buildx; do
  if [ -x "$found" ] && ! head -n 2 "$found" | grep -aq "^# Kitman's"; then real=$found; break; fi
done
[ -n "$real" ] || exit 0
real=$(readlink -f "$real")
for plugin in "$own" "$shared"; do
  if [ "$real" = "$(readlink -f "\${plugin%/*}")/docker-buildx" ]; then
    mkdir -p /etc/kitman/image-buildx
    mv -f "$real" /etc/kitman/image-buildx/docker-buildx
    real=/etc/kitman/image-buildx/docker-buildx
  fi
done
ln -sfn "$real" ${imageBuildx}
for directory in "$2" "\${own%/*}"; do
  [ -d "$directory" ] || { mkdir -p "$directory"; chown "$1" "$directory"; }
done
mkdir -p "\${shared%/*}"
for plugin in "$own" "$shared"; do
  rm -f "$plugin"
  printf '%s\\n' "$3" >"$plugin"
  chmod 755 "$plugin"
done
chown "$1" "$own"`

/**
 * What to execute as root in an Environment for the builds of its Docker to be offered the certificates it trusts; `user`
 * is what `dockerUser` printed. An image without Docker or buildx stays as it is.
 */
export const offerCertificate = (user: string) => ({
  command: ['sh', '-c', installPlugin, 'sh', ...user.trim().split('\n'), buildxPlugin(imageBuildx)],
  env: {},
  user: '0'
})

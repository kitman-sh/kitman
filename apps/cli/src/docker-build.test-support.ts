import { runCommand } from '@kitman/agent-runtime/command'
import { listening, portOf } from '@kitman/agent-runtime/half-close.test-support'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the host is a real TLS server
import { createServer } from 'node:https'

const buildHost = 'packages.test'

const answer = 'answer-of-the-test-host'

const caSubject = 'Kitman build test CA'

/** An HTTPS server for `buildHost` behind a certificate of a test CA, and the credentials it was sent. */
export const hostBehindTestCa = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-build-host-' })
  const file = (name: string) => `${directory}/${name}`
  const certificate = 'req -x509 -newkey rsa:2048 -nodes -days 1'.split(' ')

  yield* runCommand('openssl', [
    ...certificate,
    '-subj',
    `/CN=${caSubject}`,
    '-keyout',
    file('ca-key.pem'),
    '-out',
    file('ca.pem')
  ])
  yield* runCommand('openssl', [
    ...certificate,
    '-subj',
    `/CN=${buildHost}`,
    '-addext',
    `subjectAltName=DNS:${buildHost}`,
    '-addext',
    'basicConstraints=critical,CA:FALSE',
    '-CA',
    file('ca.pem'),
    '-CAkey',
    file('ca-key.pem'),
    '-keyout',
    file('key.pem'),
    '-out',
    file('cert.pem')
  ])

  const received: (string | undefined)[] = []

  const server = yield* listening(
    createServer(
      { key: yield* fs.readFileString(file('key.pem')), cert: yield* fs.readFileString(file('cert.pem')) },
      ({ headers }, response) => {
        received.push(headers.authorization)
        response.end(answer)
      }
    )
  )

  return { port: yield* portOf(server), ca: yield* fs.readFileString(file('ca.pem')), received }
})

/** Starts the image's own buildx, and gives each build the secret `kitman-ca`. */
const buildxPlugin = `#!/bin/sh
real=/usr/libexec/docker/cli-plugins/docker-buildx
secret="id=kitman-ca,src=$HOME/kitman-ca.pem"
[ "$1" != docker-cli-plugin-metadata ] || exec "$real" "$@"
# The subcommand is the first word that is neither a flag, a flag's value nor buildx itself.
found= skip=
for word do
  shift; set -- "$@" "$word"
  [ -z "$found" ] || continue
  if [ -n "$skip" ]; then skip=; continue; fi
  case $word in
    --config|--context|-c|--host|-H|--log-level|-l|--tlscacert|--tlscert|--tlskey|--builder) skip=1 ;;
    -*|buildx) ;;
    build|b) found=1; set -- "$@" --secret "$secret" ;;
    bake|f) found=1; set -- "$@" --set "*.secrets+=$secret" ;;
    *) found=1 ;;
  esac
done
exec "$real" "$@"`

const pluginFile = '~/.docker/cli-plugins/docker-buildx'

export const removePlugin = `rm ${pluginFile}`

const bundle = '/etc/ssl/certs/ca-certificates.crt'

const askForCertificate = `--mount=type=secret,id=kitman-ca,target=${bundle},mode=0444`

const reachHost = `--mount=type=secret,id=token,env=TOKEN,required=true \
  /usr/bin/curl -fsS -o /answer -H "Authorization: Bearer $TOKEN" https://${buildHost}/`

const dockerfiles = {
  asks: `RUN ${askForCertificate} ${reachHost}`,
  silent: `RUN ${reachHost}`,
  leaks: `ARG GIVEN
RUN ${askForCertificate} ${reachHost} \
  && /usr/bin/curl -fsS -o /kept file://${bundle} && echo "$TOKEN" >/token`
}

type Project = keyof typeof dockerfiles

/** Two targets, told apart by an argument: BuildKit runs a step they share only once. */
const bakeFile = (project: Project) => `group "default" { targets = ["one", "two"] }
target "one" {
  args = { TARGET = "one" }
  no-cache = true
  secret = ["id=token,env=TOKEN"]
  tags = ["${project}-bake-one"]
}
target "two" {
  inherits = ["one"]
  args = { TARGET = "two" }
  tags = ["${project}-bake-two"]
}`

const composeFile = (project: Project) => `name: ${project}
services:
  app:
    image: ${project}-$TAG
    command: ["/usr/bin/curl", "--version"]
    build: { context: ., no_cache: true, secrets: [token] }
secrets:
  token: { environment: TOKEN }`

const writeFile = (file: string, content: string) => `mkdir -p "$(dirname ${file})"
cat >${file} <<'EOF'
${content.trimEnd()}
EOF`

/**
 * Installs the plugin with `ca` as its certificate, and makes a project of each Dockerfile. Their base image is made of the
 * Environment's own files, so no build needs a registry.
 */
export const prepareBuilds = (ca: string) =>
  [
    'set -e',
    writeFile('~/ca.pem', ca),
    `cat ${bundle} ~/ca.pem >~/kitman-ca.pem`,
    writeFile(pluginFile, buildxPlugin),
    `chmod +x ${pluginFile}`,
    `tar -chC / $(for program in /bin/sh /usr/bin/curl; do ldd $program; done | grep -o '/[^ ]*' | sort -u) bin/sh usr/bin/curl ${bundle.slice(1)} 2>/dev/null | docker import - build-base >/dev/null`,
    ...(['asks', 'silent', 'leaks'] as const).flatMap(project => [
      writeFile(
        `~/${project}/Dockerfile`,
        `FROM build-base
ARG TARGET
${dockerfiles[project]}`
      ),
      writeFile(`~/${project}/docker-bake.hcl`, bakeFile(project)),
      writeFile(`~/${project}/compose.yaml`, composeFile(project))
    ])
  ].join('\n')

const flags = '--no-cache --secret id=token,env=TOKEN'

/** Each command that builds, and the tags of its images after the project's name. */
export const buildCommands = [
  { name: 'docker build', run: (project: Project) => `docker build ${flags} -t ${project}-build .`, tags: ['build'] },
  {
    name: 'docker buildx build',
    run: (project: Project) => `docker buildx build ${flags} -t ${project}-buildx .`,
    tags: ['buildx']
  },
  { name: 'docker buildx bake', run: () => 'docker buildx bake -f docker-bake.hcl', tags: ['bake-one', 'bake-two'] },
  { name: 'docker compose build', run: () => 'TAG=compose docker compose build', tags: ['compose'] },
  { name: 'docker compose up --build', run: () => 'TAG=up docker compose up --build', tags: ['up'] }
] as const

/** Runs `command` in `project` and prints `built`, or how curl failed, or else the end of what it said. */
const build = (project: Project, command: string, token: string) => `cd ~/${project}
export TOKEN='${token}'
if ${command} >~/log 2>&1 </dev/null; then echo built; else grep -om1 'curl: ([0-9]*)' ~/log || tail -n 5 ~/log; fi`

export const buildWith = (command: (typeof buildCommands)[number], project: Project, token: string) =>
  build(project, command.run(project), token)

/** Builds the image `leaks`, which keeps the certificate and `token` in a layer and has both in its history. */
export const buildLeak = (token: string) =>
  build('leaks', `docker build ${flags} --build-arg "GIVEN=$TOKEN ${caSubject}" -t leaks .`, token)

/**
 * Prints where `image` holds the host's answer, the certificate or `token`: its layers, the rest of its archive or its
 * history. The answer has to be in a layer, or the layers were not read.
 */
export const findInImage = (image: string, token: string) => `set -e
rm -rf ~/scan && mkdir -p ~/scan/saved && cd ~/scan
docker save ${image} | tar -xC saved
: >layers; docker image inspect ${image} >metadata; docker history --no-trunc ${image} >history
for blob in $(find saved -type f); do
  gzip -dc <$blob >blob 2>/dev/null || cp $blob blob
  if tar -tf blob >/dev/null 2>&1; then cat blob >>layers; else cat blob >>metadata; fi
done
echo '${answer}' >answer
echo '${token}' >reference
# In DER the subject is still text; in PEM it is not.
{ echo '${caSubject}'; grep -x '.\\{64\\}' ~/ca.pem; } >certificate
for place in layers metadata history; do
  for what in answer certificate reference; do
    if grep -aqF -f $what $place; then echo "$place: $what"; fi
  done
done`

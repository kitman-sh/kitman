import { certificateMount, certificateSecret } from '@kitman/agent-runtime/environment/environment-builds'
import { environmentBundle } from '@kitman/agent-runtime/environment/environment-trust'

const bundle = '/etc/ssl/certs/ca-certificates.crt'

const imageBuildx = '/usr/libexec/docker/cli-plugins/docker-buildx'

const reachHost = (host: string) => `--mount=type=secret,id=token,env=TOKEN,required=true \
  /usr/bin/curl -fsS -o /answer -H "Authorization: Bearer $TOKEN" https://${host}/`

const projects = ['asks', 'silent', 'leaks', 'argues'] as const

type Project = (typeof projects)[number]

const steps: Readonly<Record<Project, (host: string) => string>> = {
  asks: host => `RUN ${certificateMount} ${reachHost(host)}`,
  silent: host => `RUN ${reachHost(host)}`,
  leaks: host => `ARG GIVEN
RUN ${certificateMount} ${reachHost(host)} \
  && /usr/bin/curl -fsS -o /kept file://${bundle} && echo "$TOKEN" >/token`,
  argues: () => 'ARG TOKEN'
}

/** Two targets, told apart by an argument: BuildKit runs a step they share only once. */
const bakeFile = (project: Project) => `variable "TOKEN" { default = "" }
group "default" { targets = ["one", "two"] }
target "one" {
  args = { TARGET = "one"${project === 'argues' ? ', TOKEN = TOKEN' : ''} }
  no-cache = true
  secret = ["id=token,env=API_TOKEN"]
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
    build:
      context: .
      no_cache: true
      secrets: [token]
      args: { TARGET: app${project === 'argues' ? ', TOKEN: $TOKEN' : ''} }
secrets:
  token: { environment: API_TOKEN }`

const writeFile = (file: string, content: string) => `mkdir -p "$(dirname ${file})"
cat >${file} <<'EOF'
${content.trimEnd()}
EOF`

/**
 * Makes a project of each Dockerfile, whose steps reach `host`. Their base image is made of the Environment's own files, so
 * no build needs a registry, and holds the public certificates alone.
 */
export const prepareBuilds = (host: string) =>
  [
    'set -e',
    'mkdir -p ~/base/etc/ssl/certs',
    `tar -chC / $(for program in /bin/sh /usr/bin/curl; do ldd $program; done | grep -o '/[^ ]*' | sort -u) bin/sh usr/bin/curl 2>/dev/null | tar -xC ~/base`,
    `cat /usr/share/ca-certificates/mozilla/*.crt >~/base${bundle}`,
    'tar -cC ~/base . | docker import - build-base >/dev/null',
    ...projects.flatMap(project => [
      writeFile(
        `~/${project}/Dockerfile`,
        `FROM build-base
ARG TARGET
${steps[project](host)}`
      ),
      writeFile(`~/${project}/docker-bake.hcl`, bakeFile(project)),
      writeFile(`~/${project}/compose.yaml`, composeFile(project))
    ])
  ].join('\n')

const flags = '--no-cache --secret id=token,env=API_TOKEN'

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

type BuildCommand = (typeof buildCommands)[number]

const succeeds = (project: Project, command: string) => `cd ~/${project}
${command} >~/log 2>&1 </dev/null || { tail -n 20 ~/log; exit 1; }`

/** What the certificate of a Runner's authority says it is for: text in DER too, but not in PEM. */
const certificateSubject = 'Kitman Runner'

/**
 * Defines `look`, which prints where an image holds what the host answered, the certificate or the reference: its layers,
 * the rest of its archive or its history. The answer has to be in a layer, or the layers were not read.
 */
const lookFor = (certificate: string) => `look() (
  export LC_ALL=C
  rm -rf ~/scan; mkdir -p ~/scan/saved; cd ~/scan
  docker save "$1" | tar -xC saved
  : >layers; docker image inspect "$1" >metadata; docker history --no-trunc "$1" >history
  for blob in $(find saved -type f); do
    gzip -dc <$blob >blob 2>/dev/null || cp $blob blob
    if tar -tf blob >/dev/null 2>&1; then cat blob >>layers; else cat blob >>metadata; fi
  done
  echo 'secret.test answers' >answer
  echo "$API_TOKEN" >reference
  cat >certificate <<'EOF'
${certificateSubject}
${certificate
  .split(/\r?\n/u)
  .filter(line => /^.{64}$/u.test(line))
  .join('\n')}
EOF
  for place in layers metadata history; do
    for what in answer certificate reference; do
      if grep -aqF -f $what $place; then echo "$place: $what"; fi
    done
  done
)`

/** Builds the project `asks`, and prints where each image has what. */
export const buildAndLook = ({ run, tags }: BuildCommand, certificate: string) =>
  [
    'set -e',
    succeeds('asks', run('asks')),
    lookFor(certificate),
    ...tags.map(tag => `echo "${tag}: $(look asks-${tag})"`)
  ].join('\n')

/** Builds `project`, which has to fail, and prints the first match in what it said of each of `patterns`. */
export const buildAndFail = (project: Project, command: string, patterns: readonly string[]) => `cd ~/${project}
! ${command} >~/log 2>&1 </dev/null || { echo built; exit 1; }
${patterns.map(pattern => `grep -oFm1 -e '${pattern}' ~/log || tail -n 20 ~/log`).join('\n')}`

/** Has the image's own buildx build an image that keeps the certificate and the reference, and prints where. */
export const leakAndLook = (certificate: string) =>
  [
    'set -e',
    succeeds(
      'leaks',
      `${imageBuildx} build ${flags} --secret id=${certificateSecret},src=${environmentBundle} --build-arg "GIVEN=$API_TOKEN ${certificateSubject}" --load -t leaks .`
    ),
    lookFor(certificate),
    'look leaks'
  ].join('\n')

const printingBuildx = `#!/bin/sh
[ "$1" != docker-cli-plugin-metadata ] || exec ${imageBuildx} "$@"
echo own "$@"`

/** Puts a buildx of the user's own before the image's, which prints what it is given. */
export const ownBuildx = [
  'set -e',
  writeFile('~/.docker/cli-plugins/docker-buildx', printingBuildx),
  'chmod +x ~/.docker/cli-plugins/docker-buildx'
].join('\n')

const pluginPlaces = {
  user: '~kitman/.docker/cli-plugins/docker-buildx',
  shared: '/usr/local/lib/docker/cli-plugins/docker-buildx'
}

/** Has the image, as before Kitman's plugin, keep the buildx that prints in `place`, and a link to it in the other. */
export const linkedBuildx = (place: keyof typeof pluginPlaces) => {
  const kept = pluginPlaces[place]
  const link = pluginPlaces[place === 'user' ? 'shared' : 'user']

  return [
    'set -e',
    `rm -rf /etc/kitman/buildx /etc/kitman/image-buildx ${kept} ${link}`,
    writeFile(kept, printingBuildx),
    `chmod +x ${kept}`,
    `mkdir -p "$(dirname ${link})"`,
    `ln -s ${kept} ${link}`
  ].join('\n')
}

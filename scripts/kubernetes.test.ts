import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'

// Run by hand, as docs/agents/development.md says: it starts a kind cluster, a Kitman and VMs, and needs KVM.
const root = `${import.meta.dir}/..`

const cluster = `kitman-pods-${process.pid}`

const images = {
  runner: `${cluster}/runner:test`,
  runnerNext: `${cluster}/runner:next`,
  api: `${cluster}/api:test`,
  migrate: `${cluster}/migrate:test`
}

const api = `${cluster}-api`

const postgres = `${cluster}-postgres`

/** Pods reach it by its name in Docker's network, which this machine's own processes do not know. */
const apiUrl = `http://${api}:3000`

const minutes = (count: number) => count * 60_000

let work = ''

const spawn = (command: readonly string[], input?: string) => {
  const ran = Bun.spawnSync([...command], {
    cwd: root,
    env: { ...Bun.env, KUBECONFIG: `${work}/kubeconfig` },
    stdin: input === undefined ? 'ignore' : new TextEncoder().encode(input)
  })

  return { stdout: ran.stdout.toString(), stderr: ran.stderr.toString(), exitCode: ran.exitCode }
}

const run = (command: readonly string[], input?: string, again?: RegExp) => {
  for (let tried = 1; ; tried += 1) {
    const { stdout, stderr, exitCode } = spawn(command, input)

    if (exitCode === 0) return stdout.trim()

    if (tried === 5 || again?.test(stderr) !== true)
      throw new Error(`${command.join(' ')} exited ${exitCode}: ${stderr}\n${stdout}`)

    Bun.sleepSync(5000)
  }
}

/** On a busy machine the cluster's API answers late, which says nothing of the pods. */
const lateAnswer = /TLS handshake timeout|http2: client connection lost/u

const kubectl = (...args: readonly string[]) =>
  run(['kubectl', '--namespace', 'kitman', ...args], undefined, lateAnswer)

const until = (what: string, seconds: number, holds: () => boolean) => {
  for (let waited = 0; !holds(); waited += 1) {
    if (waited >= seconds) throw new Error(`${what} did not happen in ${seconds} s`)
    Bun.sleepSync(1000)
  }
}

const statefulSet = 'statefulset/kitman-runner'

const pod = (ordinal: number) => `kitman-runner-${ordinal}`

const logOf = (ordinal: number) => kubectl('logs', pod(ordinal))

const inPod = (ordinal: number, script: string) => kubectl('exec', pod(ordinal), '--', 'sh', '-c', script)

const podField = (ordinal: number, path: string) => kubectl('get', 'pod', pod(ordinal), '--output', `jsonpath=${path}`)

const restartsOf = (ordinal: number) => podField(ordinal, '{.status.containerStatuses[0].restartCount}')

const isReady = (ordinal: number) => podField(ordinal, '{.status.conditions[?(@.type=="Ready")].status}') === 'True'

const runnerOf = (ordinal: number) =>
  inPod(ordinal, `sed -n 's/.*"runnerId": "\\([^"]*\\)".*/\\1/p' /home/kitman/.config/kitman/runner-pod.json`)

/** As the guide says. */
const storeCode = (ordinal: number, code: string) =>
  kubectl('patch', 'secret', 'kitman-pairing-codes', '--patch', json({ stringData: { [ordinal]: code } }))

const scaleTo = (replicas: number) => kubectl('scale', statefulSet, `--replicas=${replicas}`)

const untilReady = (ordinal: number, seconds = 600) =>
  kubectl('wait', '--for=condition=Ready', `pod/${pod(ordinal)}`, `--timeout=${seconds}s`)

let workspaceId = ''

let published = ''

const json = encodeUnknownJsonStringSync

/** What `filter` finds in Kitman's answer to this person, whose session `cookies` keeps. */
const ask = (method: string, path: string, filter: string, body = '') => {
  const cookies = `${work}/cookies`

  const answer = run([
    'curl',
    '--silent',
    '--show-error',
    '--fail-with-body',
    '--request',
    method,
    '--header',
    `origin: ${apiUrl}`,
    '--cookie',
    cookies,
    '--cookie-jar',
    cookies,
    ...(body === '' ? [] : ['--json', body]),
    `http://${published}${path}`
  ])

  return run(['jq', '--raw-output', filter], answer)
}

/** What the Runners page asks for a new shared Runner. */
const makeCode = (name: string) => {
  const [id = '', code = ''] = ask(
    'POST',
    `/v1/workspaces/${workspaceId}/pairing-codes`,
    '.id, .code',
    json({ target: { kind: 'shared', name } })
  ).split('\n')

  return { id, code }
}

const endCode = (id: string) =>
  run([
    'docker',
    'exec',
    postgres,
    'psql',
    '--username',
    'kitman',
    '--command',
    `update pairing_codes set expires_at = now() - interval '1 day' where id = '${id}'`
  ])

/** The id of each Runner by its name. */
const runners = () => {
  const lines = ask('GET', `/v1/workspaces/${workspaceId}/runners`, '.items[] | "\\(.name) \\(.id)"')

  return new Map(
    lines
      .split('\n')
      .filter(line => line !== '')
      .map((line): [string, string] => [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)])
  )
}

const startKitman = () => {
  const settings = [
    ['POSTGRES_URL', `postgres://kitman:kitman@${postgres}:5432/kitman`],
    ['KITMAN_SECRET_KEYRING', `test:${run(['openssl', 'rand', '-base64', '32'])}`],
    ['BETTER_AUTH_SECRET', run(['openssl', 'rand', '-hex', '32'])],
    ['BETTER_AUTH_URL', apiUrl],
    ['KITMAN_ASSET_LOCAL_DIR', '/tmp/kitman-assets'],
    ['KITMAN_ENABLE_PASSWORD_SIGN_UP', 'true']
  ].flatMap(([name, value]) => ['--env', `${name}=${value}`])

  const database = ['--env', 'POSTGRES_USER=kitman', '--env', 'POSTGRES_PASSWORD=kitman', '--env', 'POSTGRES_DB=kitman']
  const image = run(['scripts/pull-postgres.sh'])
  const detached = ['docker', 'run', '--detach', '--network', 'kind']

  run([...detached, '--name', postgres, ...database, image])
  until('Postgres answering', 60, () => {
    const asked = spawn(['docker', 'exec', postgres, 'pg_isready', '-h', '127.0.0.1', '-U', 'kitman'])

    return asked.exitCode === 0
  })
  run(['docker', 'run', '--rm', '--network', 'kind', ...settings, images.migrate])
  run([...detached, '--name', api, '--publish', '127.0.0.1::3000', ...settings, images.api])
  until('the API answering', 60, () => {
    const asked = spawn(['docker', 'exec', api, '/app/kitman-api', '--healthcheck'])

    return asked.exitCode === 0
  })
  published = run(['docker', 'port', api, '3000/tcp'])

  ask(
    'POST',
    '/v1/auth/sign-up/email',
    '.',
    json({
      email: 'ada@example.test',
      password: 'correct-horse-battery',
      name: 'Ada'
    })
  )
  workspaceId = ask('POST', '/v1/workspaces', '.id', json({ name: 'Pods' }))
}

/** The manifest with what the guide has a person fill in, and room for five Runners on this machine. */
const editedManifest = () => {
  const kvmGroup = run(['docker', 'exec', `${cluster}-control-plane`, 'stat', '--format', '%g', '/dev/kvm'])
  const manifest = run(['cat', 'deploy/kubernetes/kitman-runner.yaml'])

  const edits = [
    ['ghcr.io/kitman-sh/runner:latest', images.runner],
    ['https://api.kitman.sh', apiUrl],
    ['# supplementalGroups: [993]', `supplementalGroups: [${kvmGroup}]`],
    ["cpu: '4'\n              memory: 16Gi", 'cpu: 500m\n              memory: 2Gi'],
    ['memory: 16Gi\n              devic.es/kvm', 'memory: 8Gi\n              devic.es/kvm']
  ] as const

  return edits.reduce((text, [from, to]) => {
    if (!text.includes(from)) throw new Error(`kitman-runner.yaml no longer has: ${from}`)

    return text.replace(from, () => to)
  }, manifest)
}

const startCluster = () => {
  run(['kind', 'create', 'cluster', '--name', cluster, '--wait', '120s', '--kubeconfig', `${work}/kubeconfig`])
  run(['kind', 'load', 'docker-image', images.runner, '--name', cluster])
  run(['kind', 'load', 'docker-image', images.runnerNext, '--name', cluster])
  run(['kubectl', 'apply', '--filename', 'deploy/kubernetes/kvm-device-plugin.yaml'])
  run(['kubectl', 'apply', '--filename', '-'], editedManifest())
  kubectl('create', 'secret', 'generic', 'kitman-pairing-codes')
}

const buildImages = () => {
  // A checkout names no Environment image of its own.
  const environment = 'ghcr.io/kitman-sh/environment'
  const inspected = run(['docker', 'buildx', 'imagetools', 'inspect', `${environment}:latest`])
  const digest = /^Digest:\s+(sha256:[0-9a-f]{64})$/mu.exec(inspected)?.[1]

  if (digest === undefined) throw new Error(`${environment}:latest has no digest`)

  for (const [target, tag] of [
    ['runner', images.runner],
    ['runtime', images.api],
    ['migrate', images.migrate]
  ] as const)
    run([
      'docker',
      'build',
      '--file',
      'apps/api/Dockerfile',
      '--target',
      target,
      '--tag',
      tag,
      '--build-arg',
      `KITMAN_ENVIRONMENT_IMAGE=${environment}@${digest}`,
      '.'
    ])

  // Distinct image tag/ID for testing OnDelete pod updates without rebuilding the full image.
  run(['docker', 'build', '--tag', images.runnerNext, '-'], `FROM ${images.runner}\nLABEL kitman.test.image=next\n`)
}

beforeAll(() => {
  work = run(['mktemp', '--directory'])
  buildImages()
  startCluster()
  startKitman()
}, minutes(30))

afterAll(() => {
  spawn(['kind', 'delete', 'cluster', '--name', cluster])
  spawn(['docker', 'rm', '--force', '--volumes', api, postgres])
  spawn(['docker', 'image', 'rm', ...Object.values(images)])
  spawn(['rm', '-rf', work])
}, minutes(5))

describe('Runner pods', () => {
  const codes: string[] = []

  test(
    'join one at a time, each with a code of its own, as a Runner of its own that ran a check in an Environment',
    () => {
      expect(kubectl('get', 'pods', '--output', 'name')).toBe('')

      for (const [ordinal, name] of ['pod-a', 'pod-b'].entries()) {
        const { code } = makeCode(name)
        codes.push(code)
        storeCode(ordinal, code)
        scaleTo(ordinal + 1)
        untilReady(ordinal)
        expect(logOf(ordinal)).toMatch(/First check: passed in \d+\.\d s/u)
      }

      const known = runners()

      expect(known.size).toBe(2)
      expect(runnerOf(0)).toBe(known.get('pod-a') ?? 'none')
      expect(runnerOf(1)).toBe(known.get('pod-b') ?? 'none')

      const volumes = kubectl('get', 'pvc', '--output', 'jsonpath={.items[*].spec.volumeName}')

      expect(new Set(volumes.split(' ')).size).toBe(2)
      expect(podField(0, '{.spec.volumes[*].persistentVolumeClaim.claimName}')).toBe('home-kitman-runner-0')
      expect(podField(1, '{.spec.volumes[*].persistentVolumeClaim.claimName}')).toBe('home-kitman-runner-1')
    },
    minutes(25)
  )

  test(
    'run without root, privilege, a capability or a host path',
    () => {
      const spec = (filter: string) =>
        run(['jq', '--compact-output', `.spec | ${filter}`], kubectl('get', 'pod', pod(0), '--output', 'json'))

      expect(spec('[.volumes[] | select(has("hostPath"))]')).toBe('[]')
      expect(spec('[.hostNetwork, .hostPID, .hostIPC]')).toBe('[null,null,null]')
      expect(
        spec(
          '[.containers[], .initContainers[]?] | map(.securityContext | [.privileged, .allowPrivilegeEscalation, .capabilities])'
        )
      ).toBe('[[null,false,{"drop":["ALL"]}]]')

      // Of every process: the user, each set of capabilities, no new privileges and a seccomp filter.
      const statuses = inPod(
        0,
        "cat /proc/[0-9]*/status | grep -E '^(Uid|Cap(Prm|Eff|Bnd)|NoNewPrivs|Seccomp):' | sort -u"
      )

      expect(statuses.split('\n').map(line => line.replaceAll(/\s+/gu, ' '))).toEqual([
        'CapBnd: 0000000000000000',
        'CapEff: 0000000000000000',
        'CapPrm: 0000000000000000',
        'NoNewPrivs: 1',
        'Seccomp: 2',
        'Uid: 1000 1000 1000 1000'
      ])
    },
    minutes(1)
  )

  test(
    'keep the Runner and its Environment when Egress alone is killed, and start it again',
    () => {
      /** The process of each program: its number, which another process never has while it runs. */
      const processOf = (part: string) => inPod(0, `pgrep --full --oldest '${part}' || true`)

      // An idle Runner keeps an Environment started for its next work.
      until('an Environment running', 180, () => processOf('_boot-vm[-]owned') !== '')

      const programs = {
        runner: 'kitman runner [s]tart',
        engine: 'smolvm-bin [s]erve',
        environment: '_boot-vm[-]owned'
      }

      const pids = () => Object.values(programs).map(processOf)
      const before = pids()
      const egress = processOf('kitman egress [s]erve')

      expect(before.every(pid => /^\d+$/u.test(pid))).toBe(true)
      expect(egress).toMatch(/^\d+$/u)
      inPod(0, `kill -KILL ${egress}`)
      until('Egress starting again', 60, () => {
        const now = processOf('kitman egress [s]erve')

        return now !== '' && now !== egress
      })
      until('the pod being ready', 60, () => isReady(0))
      expect(pids()).toEqual(before)
      expect(restartsOf(0)).toBe('0')
    },
    minutes(6)
  )

  test(
    'wait for a valid code and say what is wrong, without being ready and without a restart',
    () => {
      const ended = makeCode('pod-ended')
      endCode(ended.id)
      storeCode(3, codes[0] ?? '')
      storeCode(4, ended.code)
      scaleTo(5)

      for (const [ordinal, reason] of [
        [2, 'There is no pairing code under 2 in the Secret.'],
        [3, 'The pairing code under 3 was already used.'],
        [4, 'The pairing code under 4 has ended.']
      ] as const) {
        until(`${pod(ordinal)} saying: ${reason}`, 240, () => {
          const { stdout } = spawn(['kubectl', '--namespace', 'kitman', 'logs', pod(ordinal)])

          return stdout.includes(reason)
        })
        // Long enough to read its code again.
        Bun.sleepSync(15_000)
        expect(logOf(ordinal)).toContain('Make a pairing code for a new shared Runner on the Runners page')
        expect(isReady(ordinal)).toBe(false)
        expect(restartsOf(ordinal)).toBe('0')
        expect(podField(ordinal, '{.status.phase}')).toBe('Running')
      }

      expect(runners().size).toBe(2)
    },
    minutes(15)
  )

  test(
    'join once a fresh code is stored, without being restarted',
    () => {
      const uid = podField(4, '{.metadata.uid}')
      storeCode(4, makeCode('pod-fresh').code)
      untilReady(4)
      expect(podField(4, '{.metadata.uid}')).toBe(uid)
      expect(restartsOf(4)).toBe('0')
      expect(runners().get('pod-fresh') ?? 'none').toBe(runnerOf(4))
    },
    minutes(12)
  )

  test(
    'come back as the same Runner once deleted, with their code gone from the Secret',
    () => {
      const [uid, runner] = [podField(0, '{.metadata.uid}'), runnerOf(0)]
      kubectl(
        'patch',
        'secret',
        'kitman-pairing-codes',
        '--type',
        'json',
        '--patch',
        '[{"op":"remove","path":"/data/0"}]'
      )
      kubectl('delete', 'pod', pod(0))
      until('a new pod', 120, () => {
        const { exitCode, stdout } = spawn([
          'kubectl',
          '--namespace',
          'kitman',
          'get',
          'pod',
          pod(0),
          '--output=jsonpath={.metadata.uid}'
        ])

        return exitCode === 0 && stdout !== uid
      })
      untilReady(0)
      expect(runnerOf(0)).toBe(runner)
      expect(logOf(0)).toContain(`Runner ${runner} takes work`)
      expect(runners().size).toBe(3)
    },
    minutes(12)
  )

  test(
    'uses OnDelete so changing the image leaves running pods alone until drained and replaced, keeping identity and snapshots',
    () => {
      const strategy = kubectl('get', statefulSet, '--output=jsonpath={.spec.updateStrategy.type}')
      expect(strategy).toBe('OnDelete')

      const [uid, runner] = [podField(0, '{.metadata.uid}'), runnerOf(0)]

      const snapshotsDir = `/home/kitman/.kitman/runner/data/engines/${runner}/snapshots`

      // Seed a marker in snapshots/ so we verify snapshot storage on the PVC survives pod replacement
      // without including ephemeral programs/ and state/ entries (spare VMs and SQLite WAL/SHM files).
      inPod(0, `mkdir -p ${snapshotsDir} && printf '%s' '${uid}' > ${snapshotsDir}/.drain-test-marker`)

      const snapshotsOf = () => inPod(0, `find ${snapshotsDir} -maxdepth 3 -type f 2>/dev/null | sort`)

      const snapshotsBefore = snapshotsOf()

      expect(snapshotsBefore).toContain(`${snapshotsDir}/.drain-test-marker`)

      // Change the StatefulSet image; OnDelete must leave pod-0 untouched while pod-1 continues working.
      kubectl('set', 'image', statefulSet, `runner=${images.runnerNext}`)
      Bun.sleepSync(5_000)
      expect(podField(0, '{.metadata.uid}')).toBe(uid)
      expect(podField(0, '{.spec.containers[0].image}')).toBe(images.runner)
      expect(isReady(0)).toBe(true)
      expect(isReady(1)).toBe(true)

      // Drain pod-0 through the API endpoint `kitman runner drain` calls.
      ask('POST', `/v1/runners/${runner}/drain`, '.')

      until(`${pod(0)} drained and stopped`, 120, () => {
        const { stdout } = spawn(['kubectl', '--namespace', 'kitman', 'logs', pod(0)])

        return stdout.includes('drained and stopped') && !isReady(0)
      })

      // Delete pod-0 so the StatefulSet replaces it from the new image on the same volume.
      kubectl('delete', 'pod', pod(0))
      until('a new pod on the new image', 120, () => {
        const { exitCode, stdout } = spawn([
          'kubectl',
          '--namespace',
          'kitman',
          'get',
          'pod',
          pod(0),
          '--output=jsonpath={.metadata.uid}'
        ])

        return exitCode === 0 && stdout !== uid
      })
      untilReady(0)

      expect(podField(0, '{.spec.containers[0].image}')).toBe(images.runnerNext)
      expect(runnerOf(0)).toBe(runner)
      expect(isReady(1)).toBe(true)

      const snapshotsAfter = snapshotsOf()

      expect(snapshotsAfter).toBe(snapshotsBefore)
      expect(inPod(0, `cat ${snapshotsDir}/.drain-test-marker`)).toBe(uid)
      inPod(0, `rm -f ${snapshotsDir}/.drain-test-marker`)

      const state = ask('GET', `/v1/runners/${runner}/state`, '.updateDrain // "none"')
      expect(state).toBe('none')
    },
    minutes(12)
  )
})

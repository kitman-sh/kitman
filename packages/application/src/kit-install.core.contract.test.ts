import * as BunServices from '@effect/platform-bun/BunServices'
import { materializeKitSetup } from '@kitman/agent-runtime/kit-setup-materializer'
import { afterAll, beforeAll, expect, it } from '@effect/vitest'
import { digestSha256, digestSha512 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { KitDeclarations } from '@kitman/core/kit-declarations'
import { SetupArchive } from '@kitman/core/kit-setup'
import { NpmRegistry, NpmRegistryError } from '@kitman/core/npm-registry'
import { auditEvents, kits, kitVersions } from '@kitman/db'
import { and, eq, sql } from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { KitmanDb } from './db'
import type { FixtureKit } from './fake-npm-registry.test-support'
import { ControlPlaneRelease } from './kit-compatibility'
import { contract, createKitInstallHarness, scheduled, skillKit } from './kit-install.test-support'
import { KitStore } from './kit.store'
import { ProgramRunStore } from './program-run.store'

contract('Kits installed from npm against Postgres and a fake registry', () => {
  const h = createKitInstallHarness('core', '@fixture-core')

  const {
    id,
    workspaceId,
    teamId,
    adminId,
    memberId,
    admin,
    member,
    team,
    workspace,
    pkg,
    run,
    publish,
    install,
    refusal,
    installed,
    deploy,
    admit,
    pinsOf,
    follow
  } = h

  beforeAll(() => h.setupAll(), 60_000)

  afterAll(() => h.teardownAll())

  it.live(
    'refuses a package with no built Kit, a tampered tarball, an unserved protocol and records only a deploy may declare, recording nothing',
    () =>
      Effect.gen(function* () {
        yield* h.npm
          .publishFiles(pkg('plain'), '1.2.0', {
            'package.json': encodeJsonStringSync({ name: pkg('plain'), version: '1.2.0' })
          })
          .pipe(Effect.provide(BunServices.layer))

        expect(yield* refusal(team, pkg('plain'))).toBe(
          `${pkg('plain')}@1.2.0 is not a Kitman Kit: add \`kitman kit build\` to its prepack and publish again`
        )

        yield* publish(skillKit(pkg('tampered'), '1.0.0'))
        yield* h.npm.tamper(pkg('tampered'), '1.0.0')
        const tampered = yield* refusal(team, pkg('tampered'))

        expect(tampered).toMatch(
          /^@fixture-core\/tampered@1\.0\.0's tarball does not match npm's integrity: expected sha512-\S+, got sha512-\S+; its publisher must publish a new version$/u
        )
        expect(tampered).toContain(`expected sha512-${digestSha512(new Uint8Array([1]), 'base64')}, got`)

        yield* publish({ ...skillKit(pkg('old-protocol'), '1.0.0'), protocolVersion: 0 })

        expect(yield* refusal(team, pkg('old-protocol'))).toBe(
          `${pkg('old-protocol')}@1.0.0 was built for Runner protocol 0, which this Kitman no longer serves. Rebuild with kitman ≥ the release that builds protocol 1, and publish again`
        )

        yield* publish(skillKit(pkg('scheduled'), '1.0.0', 'research', scheduled))

        expect(yield* refusal(team, pkg('scheduled'))).toBe(
          `${pkg('scheduled')}@1.0.0 declares schedules. Only the Kit you deploy may declare these: extend ${pkg('scheduled')} from it instead`
        )

        expect(yield* installed(team)).toEqual([])
      }),
    120_000
  )

  it.live(
    'installs a Kit that defines Steps, as the official Kit does since 0.15.0',
    () =>
      Effect.gen(function* () {
        yield* publish({
          name: pkg('stepped'),
          version: '1.0.0',
          config: `import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { defineKit, step } from '@kitman-sh/sdk/loop'

export const noted = step('noted', { payload: {}, success: Schema.Struct({}), error: Schema.Never, run: () => Effect.succeed({}) })

export default defineKit({
  setup: { skills: [{ name: 'stepped', policy: 'recommended', source: { kind: 'local_path', path: 'skills/stepped' } }] }
})
`,
          files: { 'skills/stepped/SKILL.md': 'stepped' }
        })

        yield* install(team, pkg('stepped'))

        expect((yield* installed(team)).map(kit => kit.name)).toEqual([pkg('stepped')])
        yield* run(KitStore.use(store => store.remove({ ...team, name: pkg('stepped'), actor: admin })))
      }),
    120_000
  )

  it.live(
    'installs a version the store holds again without fetching its tarball',
    () =>
      Effect.gen(function* () {
        yield* publish(skillKit(pkg('held'), '1.0.0', 'held'))
        yield* install(team, pkg('held'))
        yield* run(KitStore.use(store => store.remove({ ...team, name: pkg('held'), actor: admin })))

        const offline = {
          ...h.npm.registry,
          kit: (name: string, version: string) =>
            Effect.fail(new NpmRegistryError({ kind: 'unreachable', message: `fetched ${name}@${version}` }))
        }

        const kit = yield* run(
          KitStore.use(store => store.install({ ...workspace, name: pkg('held'), actor: admin })).pipe(
            Effect.provideService(NpmRegistry, offline)
          )
        )

        expect([kit.name, kit.version]).toEqual([pkg('held'), '1.0.0'])

        yield* run(KitStore.use(store => store.remove({ ...workspace, name: pkg('held'), actor: admin })))
      }),
    120_000
  )

  it.live(
    'previews a version the store holds without fetching it, and lists no install among the deployed Kits',
    () =>
      Effect.gen(function* () {
        yield* publish(skillKit(pkg('previewed'), '1.0.0', 'previewed'))
        yield* install(team, pkg('previewed'))

        const offline = {
          ...h.npm.registry,
          kit: (name: string, version: string) =>
            Effect.fail(new NpmRegistryError({ kind: 'unreachable', message: `fetched ${name}@${version}` }))
        }

        const preview = yield* run(
          KitStore.use(store => store.preview({ workspaceId, name: pkg('previewed'), version: '1.0.0' })).pipe(
            Effect.provideService(NpmRegistry, offline)
          )
        )

        const latest = yield* run(
          KitStore.use(store => store.preview({ workspaceId, name: pkg('previewed') })).pipe(
            Effect.provideService(NpmRegistry, offline)
          )
        )

        const deployed = yield* run(KitStore.use(store => store.list(team)))

        expect([preview.name, preview.version]).toEqual([pkg('previewed'), '1.0.0'])
        expect([latest.name, latest.version]).toEqual([pkg('previewed'), '1.0.0'])
        expect(deployed.map(kit => kit.name)).not.toContain(pkg('previewed'))

        yield* run(KitStore.use(store => store.remove({ ...team, name: pkg('previewed'), actor: admin })))

        const audited = yield* run(
          KitmanDb.use(db =>
            db
              .select({ entityType: auditEvents.entityType, action: auditEvents.action })
              .from(auditEvents)
              .where(
                and(
                  eq(auditEvents.workspaceId, team.workspaceId),
                  sql`${auditEvents.metadataJson}->>'name' = ${pkg('previewed')}`
                )
              )
              .orderBy(auditEvents.createdAt, auditEvents.id)
          )
        )

        expect(audited).toEqual([
          { entityType: 'kit', action: 'kit.installed' },
          { entityType: 'kit', action: 'kit.removed' }
        ])
      }),
    120_000
  )

  it.live(
    'refuses a Kit that gives a skill another installed Kit on the Team gives, and records nothing of it',
    () =>
      Effect.gen(function* () {
        yield* publish(skillKit(pkg('research-a'), '1.0.0'))
        yield* publish(skillKit(pkg('research-b'), '1.0.0'))
        yield* install(team, pkg('research-a'))

        expect(yield* refusal(team, pkg('research-b'))).toBe(
          `Kits ${pkg('research-a')} and ${pkg('research-b')} both give this Team the skill research; remove one, or extend both, in the order you want them to win, in a Kit you deploy`
        )
        expect((yield* installed(team)).map(kit => kit.name)).toEqual([pkg('research-a')])

        yield* run(KitStore.use(store => store.remove({ ...team, name: pkg('research-a'), actor: admin })))
      }),
    120_000
  )

  it.live(
    "installs on the Workspace for an admin only, records a person's own install for them alone, and pins it in the next Run",
    () =>
      Effect.gen(function* () {
        yield* publish(skillKit(pkg('workspace-kit'), '1.0.0', 'house-style'))

        expect(yield* refusal(workspace, pkg('workspace-kit'), member)).toBe(
          "Only a Workspace owner or admin changes the Workspace's Kits"
        )

        const kit = yield* install(workspace, pkg('workspace-kit'))

        expect([kit.name, kit.owner, kit.version, kit.actsFor]).toEqual([
          pkg('workspace-kit'),
          'workspace',
          '1.0.0',
          adminId
        ])

        yield* publish(skillKit(pkg('own-kit'), '1.0.0', 'notes'))
        yield* install({ workspaceId, userId: memberId }, pkg('own-kit'), member)

        expect((yield* installed({ workspaceId, userId: memberId })).map(own => own.name)).toEqual([pkg('own-kit')])
        expect(yield* installed({ workspaceId, userId: adminId })).toEqual([])
        expect((yield* installed(workspace)).map(own => own.name)).toEqual([pkg('workspace-kit')])

        const pins = yield* pinsOf((yield* admit()).id)

        expect(pins.map(pin => [pin.name, pin.version, pin.layer])).toEqual([
          [pkg('workspace-kit'), '1.0.0', 'workspace']
        ])

        yield* run(KitStore.use(store => store.remove({ ...workspace, name: pkg('workspace-kit'), actor: admin })))
      }),
    120_000
  )

  it.live(
    'records the npm name, version and integrity each installed version came from',
    () =>
      Effect.gen(function* () {
        yield* publish(skillKit(pkg('sourced'), '1.0.0', 'sourced'))
        yield* install(team, pkg('sourced'))

        const { integrity } = yield* h.npm.registry.kit(pkg('sourced'), '1.0.0')

        const [version] = yield* run(
          KitmanDb.use(db =>
            db
              .select({
                name: kitVersions.npmName,
                version: kitVersions.npmVersion,
                integrity: kitVersions.npmIntegrity
              })
              .from(kitVersions)
              .innerJoin(kits, eq(kits.id, kitVersions.kitId))
              .where(and(eq(kits.teamId, teamId), eq(kits.name, pkg('sourced'))))
          )
        )

        expect(integrity).toMatch(/^sha512-/u)
        expect(version).toEqual({ name: pkg('sourced'), version: '1.0.0', integrity })

        yield* run(KitStore.use(store => store.remove({ ...team, name: pkg('sourced'), actor: admin })))
      }),
    120_000
  )

  it.live(
    'refuses to install a Kit whose name is deployed on the Team, naming its repository',
    () =>
      Effect.gen(function* () {
        yield* publish(skillKit(pkg('deployed'), '1.0.0', 'deployed'))
        yield* deploy(pkg('deployed'), { loops: [], agents: {} }, { repository: 'gitlab.com/acme/config', clean: true })

        expect(yield* refusal(team, pkg('deployed'))).toBe(
          `${pkg('deployed')} is deployed to this Team from gitlab.com/acme/config; change it there, or remove it before installing it from npm`
        )
      }),
    120_000
  )

  it.live(
    'never starts a Run on a Kit whose Loop calls a host Step this Kitman does not serve, as a Kit built by a newer kitman does',
    () =>
      Effect.gen(function* () {
        const name = pkg('unserved-host-step')
        const loop = `${id}-unserved-reader`

        const criteriaReader = (version: string): FixtureKit => ({
          name,
          version,
          config: `import { defineKit } from '@kitman-sh/sdk/loop'
import reader from './reader'

export default defineKit({ loops: [reader] })
`,
          files: {
            'reader.ts': `import { defineLoop, taskCriteria } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

export default defineLoop({
  id: '${loop}',
  title: 'Criteria reader',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  agents: {},
  checkout: 'none',
  capabilities: [],
  when: [],
  run: () => Effect.as(taskCriteria('criteria'), {})
})
`
          }
        })

        /** The host Step a newer kitman lends and this Kitman has no handler for. */
        const unserved = 'hostStepFromANewerKitman'

        const callingUnserved = (declarations: KitDeclarations): KitDeclarations => ({
          ...declarations,
          loops: declarations.loops.map(({ outline = [], ...manifest }) => ({
            ...manifest,
            outline: outline.map(node =>
              node.kind === 'step' && node.step === 'taskCriteria' ? { ...node, step: unserved } : node
            )
          }))
        })

        yield* publish(criteriaReader('1.0.0'))
        yield* install(team, name)

        yield* publish({ ...criteriaReader('1.1.0'), declarations: callingUnserved })

        const published = yield* h.npm.registry.kit(name, '1.1.0')

        const outlined = (yield* Schema.decodeUnknownEffect(KitDeclarations)(published.declarations)).loops.flatMap(
          manifest => manifest.outline ?? []
        )

        expect(outlined.map(node => (node.kind === 'step' ? node.step : node.kind))).toContain(unserved)

        yield* follow()

        const started = yield* run(
          ProgramRunStore.use(store =>
            Effect.exit(
              store.admit({
                ...team,
                loop,
                input: {},
                actor: { actorType: 'human', actorId: adminId },
                requestedByUserId: adminId
              })
            )
          )
        )

        if (Exit.isSuccess(started)) {
          const pins = yield* pinsOf(started.value.id)
          expect(pins.find(pin => pin.name === name)?.version).toBe('1.0.0')
        } else {
          expect(String(Cause.squash(started.cause))).toContain(`${name}@1.1.0`)
        }
      }),
    240_000
  )

  it.live(
    'an older Kitman keeps a Kit on the version whose host Steps it serves, and refuses a Run of a newer one already current',
    () =>
      Effect.gen(function* () {
        const name = pkg('newer-host-step')
        const loop = `${id}-criteria-reader`
        const served = yield* ControlPlaneRelease

        const older = {
          version: '0.68.3',
          hostSteps: new Set([...served.hostSteps].filter(step => step !== 'taskCriteria'))
        }

        const onOlder = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(effect, ControlPlaneRelease, older)

        const criteriaReader = (version: string, body: string): FixtureKit => ({
          name,
          version,
          config: `import { defineKit } from '@kitman-sh/sdk/loop'
import reader from './reader'

export default defineKit({ loops: [reader] })
`,
          files: {
            'reader.ts': `import { defineLoop, taskCriteria } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

export default defineLoop({
  id: '${loop}',
  title: 'Criteria reader',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  agents: {},
  checkout: 'none',
  capabilities: [],
  when: [],
  run: () => ${body}
})
`
          }
        })

        const admitReader = ProgramRunStore.use(store =>
          store.admit({
            ...team,
            loop,
            input: {},
            actor: { actorType: 'human', actorId: adminId },
            requestedByUserId: adminId
          })
        )

        yield* publish({
          ...criteriaReader('1.0.0', 'Effect.succeed({})'),
          kitman: '0.68.3',
          hostSteps: [...older.hostSteps]
        })
        yield* run(onOlder(KitStore.use(store => store.install({ ...team, name, actor: admin }))))

        yield* publish({ ...criteriaReader('1.1.0', "Effect.as(taskCriteria('criteria'), {})"), kitman: '0.69.0' })

        const needs = `${name}@1.1.0 needs Kitman 0.69.0 or newer: it calls host Steps this Kitman (0.68.3) does not serve (taskCriteria)`

        yield* run(onOlder(KitStore.use(store => store.followReleases([workspaceId]))))

        const held = (yield* installed(team)).find(kit => kit.name === name)
        expect([held?.version, held?.problem?.startsWith(needs)]).toEqual(['1.0.0', true])
        expect((yield* pinsOf((yield* run(onOlder(admitReader))).id)).find(pin => pin.name === name)?.version).toBe(
          '1.0.0'
        )

        expect(
          yield* run(onOlder(KitStore.use(store => Effect.flip(store.install({ workspaceId, name, actor: admin })))))
        ).toMatchObject({ code: 'kit_needs_newer_kitman', message: expect.stringContaining(needs) })

        yield* publish({ ...criteriaReader('1.2.0', "Effect.as(taskCriteria('criteria'), {})"), legacy: true })
        const legacyNeeds = `${name}@1.2.0 needs a newer Kitman: it calls host Steps this Kitman (0.68.3) does not serve (taskCriteria)`

        yield* run(onOlder(KitStore.use(store => store.followReleases([workspaceId]))))
        const stillHeld = (yield* installed(team)).find(kit => kit.name === name)
        expect([stillHeld?.version, stillHeld?.problem?.startsWith(legacyNeeds)]).toEqual(['1.0.0', true])

        const personal = { workspaceId, userId: adminId }
        yield* run(onOlder(KitStore.use(store => store.install({ ...personal, name, actor: admin }))))
        expect((yield* installed(personal)).find(kit => kit.name === name)?.version).toBe('1.2.0')

        // As after production rolls back from the Kitman that moved the install.
        yield* follow()
        expect((yield* installed(team)).find(kit => kit.name === name)?.version).toBe('1.2.0')

        const refused = yield* run(onOlder(Effect.flip(admitReader)))
        expect(refused).toMatchObject({ code: 'kit_needs_newer_kitman', message: expect.stringContaining(legacyNeeds) })
      }),
    240_000
  )

  it.live.each([
    ['removed', (name: string) => KitStore.use(store => store.remove({ ...team, name, actor: admin })), []],
    [
      'pinned',
      (name: string) => KitStore.use(store => store.pin({ ...team, name, version: '1.0.0', actor: admin })),
      [['1.0.0', '1.0.0', adminId]]
    ],
    [
      'added by another member',
      (name: string) => KitStore.use(store => store.install({ ...team, name, actor: member })),
      [['1.1.0', undefined, memberId]]
    ]
  ] as const)(
    'leaves an install %s while the worker was fetching its release as it was left',
    ([outcome, during, expected]) =>
      Effect.gen(function* () {
        const name = pkg(`raced-${outcome.replaceAll(' ', '-')}`)

        yield* publish(skillKit(name, '1.0.0', name.slice('@fixture-core/'.length)))
        yield* install(team, name)
        yield* publish(skillKit(name, '1.1.0', name.slice('@fixture-core/'.length)))

        let raced = false

        const racing = {
          ...h.npm.registry,
          kit: (kit: string, version: string) =>
            Effect.andThen(
              kit === name && !raced
                ? Effect.andThen(
                    Effect.sync(() => (raced = true)),
                    during(name)
                  )
                : Effect.void,
              h.npm.registry.kit(kit, version)
            )
        }

        yield* run(
          KitStore.use(store => store.followReleases([workspaceId])).pipe(Effect.provideService(NpmRegistry, racing))
        )

        const left = (yield* installed(team)).filter(kit => kit.name === name)

        expect(raced).toBe(true)
        expect(left.map(kit => [kit.version, kit.pinnedVersion, kit.actsFor])).toEqual(expected)
      }),
    120_000
  )

  it.live(
    'installs two Kits that carry one base Kit, its Loop and Agent counting once',
    () =>
      Effect.gen(function* () {
        const base = {
          'base/package.json': encodeJsonStringSync({ name: pkg('shared-base'), version: '1.0.0', type: 'module' }),
          'base/kitman.config.ts': `import { defineKit } from '@kitman-sh/sdk/loop'
import step from './step'

export default defineKit({ loops: [step], agents: { 'shared-agent': { instructions: 'Share.' } } })
`,
          'base/step.ts': `import { defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

export default defineLoop({
  id: 'shared-step',
  title: 'Shared step',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  agents: {},
  checkout: 'none',
  capabilities: [],
  when: [],
  run: () => Effect.succeed({})
})
`
        }

        const extending = (name: string): FixtureKit => ({
          name,
          version: '1.0.0',
          config: `import { defineKit } from '@kitman-sh/sdk/loop'
import base from './base/kitman.config.ts'

export default defineKit({ extends: [base] })
`,
          files: base
        })

        yield* publish(extending(pkg('left-of-base')))
        yield* publish(extending(pkg('right-of-base')))
        yield* install(team, pkg('left-of-base'))
        yield* install(team, pkg('right-of-base'))

        expect((yield* installed(team)).map(kit => kit.name)).toEqual(
          expect.arrayContaining([pkg('left-of-base'), pkg('right-of-base')])
        )
      }),
    120_000
  )

  it.live(
    'pins a dist-tag at the exact version it names now, which a later Add keeps',
    () =>
      Effect.gen(function* () {
        yield* publish(skillKit(pkg('tagged'), '1.0.0', 'tagged'))
        yield* install(team, pkg('tagged'))
        yield* publish(skillKit(pkg('tagged'), '1.1.0', 'tagged'))

        const pinned = yield* run(
          KitStore.use(store => store.pin({ ...team, name: pkg('tagged'), version: 'latest', actor: admin }))
        )

        yield* publish(skillKit(pkg('tagged'), '1.2.0', 'tagged'))
        const added = yield* install(team, pkg('tagged'))

        expect([pinned.version, pinned.pinnedVersion]).toEqual(['1.1.0', '1.1.0'])
        expect([added.version, added.pinnedVersion]).toEqual(['1.1.0', '1.1.0'])
      }),
    120_000
  )

  it.live(
    "lets a Team's deployed Kit give a skill its installed Kit gives, the deployed Kit's coming first and winning",
    () =>
      Effect.gen(function* () {
        yield* publish(skillKit(pkg('installed-research'), '1.0.0'))
        yield* install(team, pkg('installed-research'))

        const ownResearch = new TextEncoder().encode(
          encodeJsonStringSync({
            setup: {
              skills: [
                { name: 'research', policy: 'recommended', source: { kind: 'local_path', path: 'skills/research' } }
              ]
            },
            files: { 'skills/research/SKILL.md': { utf8: 'Research the way this Team does' } }
          })
        )

        const setup = digestSha256(ownResearch, 'hex')

        yield* run(KitStore.use(store => store.uploadBundle({ bundle: ownResearch, digest: setup })))
        yield* deploy(pkg('team-config'), {
          loops: [],
          agents: {},
          carried: [{ name: pkg('team-config'), version: '1.0.0', setup, loops: [], agents: [] }]
        })

        const pins = (yield* pinsOf((yield* admit()).id)).filter(pin =>
          [pkg('team-config'), pkg('installed-research')].includes(pin.name)
        )

        expect(pins.map(pin => pin.name)).toEqual([pkg('team-config'), pkg('installed-research')])

        const archives = yield* Effect.forEach(pins, pin =>
          run(ProgramRunStore.use(store => store.bundle({ workspaceId, digest: pin.setupDigest }))).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(SetupArchive))),
            Effect.map(archive => ({ name: pin.name, version: pin.version, archive }))
          )
        )

        expect(materializeKitSetup('claude', archives).files['.claude/skills/research/SKILL.md']).toBe(
          'Research the way this Team does'
        )
      }),
    120_000
  )

  it.live(
    'moves an unpinned install whose current version declares a capability that no longer exists to the release its channel follows',
    () =>
      Effect.gen(function* () {
        const name = pkg('pre-rename')

        const missionReader = (version: string): FixtureKit => ({
          name,
          version,
          config: `import { defineKit } from '@kitman-sh/sdk/loop'
import reader from './reader'

export default defineKit({ loops: [reader] })
`,
          files: {
            'reader.ts': `import { defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

export default defineLoop({
  id: 'pre-rename-reader',
  title: 'Pre-rename reader',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  agents: {},
  checkout: 'none',
  capabilities: ['read_mission'],
  when: [],
  run: () => Effect.succeed({})
})
`
          }
        })

        yield* publish(missionReader('1.0.0'))
        yield* install(team, name)

        // As a version stored before the Mission rename declares it.
        yield* run(
          KitmanDb.use(db =>
            db.execute(
              sql`UPDATE kit_versions SET declarations_json = replace(declarations_json::text, 'read_mission', 'read_project')::jsonb
                WHERE kit_id IN (SELECT id FROM kits WHERE name = ${name} AND workspace_id = ${workspaceId})`
            )
          )
        )

        yield* publish(missionReader('1.1.0'))
        yield* follow()

        const moved = (yield* installed(team)).find(kit => kit.name === name)

        expect([moved?.version, moved?.problem]).toEqual(['1.1.0', undefined])
      }),
    120_000
  )
})

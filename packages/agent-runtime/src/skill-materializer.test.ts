import * as BunServices from '@effect/platform-bun/BunServices'
import type { AgentEnvironment, AgentSkillRequirement } from '@kitman/core'
import { describe, expect, it, test } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { gitSkillRepository } from './git-skill-repository.test-support'
import { fakeSourceResolver } from './source-resolver.test-support'
import {
  AgentEnvironmentMaterializationError,
  applyAgentEnvironmentMaterialization,
  previewAgentEnvironmentMaterialization,
  skillIdentity
} from './skill-materializer'

const kitmanSkill = (name: string, contentMarkdown?: string, skillId = `skill-${name}`) => ({
  item: {
    name,
    policy: 'recommended' as const,
    source: { kind: 'kitman' as const, skillId, ...(contentMarkdown === undefined ? undefined : { contentMarkdown }) }
  },
  source: { kind: 'user_kit' as const, userId: 'user-1', kitId: 'kit-1' }
})

const skill = (item: AgentSkillRequirement) => ({
  item,
  source: { kind: 'team_kit' as const, kitId: 'kit-1', label: 'One' }
})

describe('AgentEnvironment skill materialization', () => {
  it.effect('writes Kitman skills into the managed cache and exposes them to the harness', () =>
    Effect.gen(function* () {
      const plan = yield* previewAgentEnvironmentMaterialization({
        rootDir: '/home/user',
        scope: 'user',
        environment: environment({ skills: [kitmanSkill('Kitman Core', 'Use Kitman.')] })
      })

      expect(plan.operations).toEqual([
        expect.objectContaining({
          kind: 'write_skill',
          path: expect.stringMatching(
            /^\/home\/user\/\.kitman\/agent-environment\/skills\/kitman\/[a-f0-9]{16}\/kitman-core\/SKILL\.md$/u
          ),
          content: '---\nname: kitman-core\ndescription: "Kitman Core"\n---\n\nUse Kitman.\n'
        }),
        expect.objectContaining({
          kind: 'symlink_skill',
          targetRoot: '/home/user/.agents/skills',
          targetPath: expect.stringMatching(/^\/home\/user\/\.agents\/skills\/kitman-core-[a-f0-9]{16}$/u)
        }),
        expect.objectContaining({ kind: 'unlink_stale_links', path: '/home/user/.agents/skills' }),
        expect.objectContaining({ kind: 'write_codex_marketplace' })
      ])
      expect(plan.materializedSkills).toEqual([expect.objectContaining({ name: 'Kitman Core', managed: true })])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('reports sources it cannot install, naming the Kit, and fails required ones', () =>
    Effect.gen(function* () {
      const plan = yield* previewAgentEnvironmentMaterialization({
        environment: environment({
          skills: [skill({ name: 'external', policy: 'recommended', source: { kind: 'skills_sh', slug: 'external' } })]
        })
      })

      expect(plan.operations.map(operation => operation.kind)).toEqual(['unlink_stale_links'])
      expect(plan.warnings.map(warning => warning.message)).toEqual([
        'Skill external (from Kit One) comes from skills_sh, which Kitman cannot install yet; only Kitman and git skills are installed. Remove it from the Kit or make it recommended.'
      ])

      const failure = yield* Effect.flip(
        previewAgentEnvironmentMaterialization({
          environment: environment({
            skills: [
              skill({
                name: 'pinned',
                policy: 'required',
                source: { kind: 'package', packageName: 'skills', version: '1.0.0' }
              })
            ]
          })
        })
      )

      expect(failure).toBeInstanceOf(AgentEnvironmentMaterializationError)
      expect(failure.message).toContain('Skill pinned (from Kit One) comes from package')
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('refuses a git skill whose URL is not https', () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(
        previewAgentEnvironmentMaterialization({
          environment: environment({
            skills: [
              skill({ name: 'ext', policy: 'required', source: { kind: 'git', url: 'ext::sh -c id', ref: 'a' } })
            ]
          })
        })
      )

      expect(failure.message).toContain('Git skill ext (from Kit One) must come from an https URL, not ext::sh -c id.')
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('plans nothing for a recommended git skill it warns about', () =>
    Effect.gen(function* () {
      const ref = 'a'.repeat(40)

      const sources = [
        { noInstall: true, url: 'https://git.test/skills.git', ref },
        { noInstall: false, url: 'file:///tmp/skills', ref },
        { noInstall: false, url: 'https://git.test/skills.git', ref: 'unpublished' }
      ]

      for (const { noInstall, ...source } of sources) {
        const plan = yield* previewAgentEnvironmentMaterialization({
          noInstall,
          environment: environment({
            skills: [skill({ name: 'research', policy: 'recommended', source: { kind: 'git', ...source } })]
          })
        })

        expect(plan.warnings).toHaveLength(1)
        expect(plan.operations.filter(operation => operation.kind !== 'unlink_stale_links')).toEqual([])
        expect(plan.materializedSkills).toEqual([])
      }
    }).pipe(fakeSourceResolver({}).provide, Effect.provide(BunServices.layer))
  )

  it.effect('fetches a git skill at the commit its ref names, or at its default branch head without one', () =>
    Effect.gen(function* () {
      const url = 'https://git.test/skills.git'
      const [head, branch, pinned] = ['d', 'b', 'c'].map(digit => digit.repeat(40))
      const resolver = fakeSourceResolver({ [url]: head ?? '', [`${url}#release`]: branch ?? '' })

      const plan = yield* previewAgentEnvironmentMaterialization({
        environment: environment({
          skills: [
            skill({ name: 'latest', policy: 'required', source: { kind: 'git', url, path: 'skills/latest' } }),
            skill({ name: 'branch', policy: 'required', source: { kind: 'git', url, ref: 'release' } }),
            skill({ name: 'pinned', policy: 'required', source: { kind: 'git', url, ref: pinned ?? '' } })
          ]
        })
      }).pipe(resolver.provide)

      expect(
        plan.operations.flatMap(operation =>
          operation.kind === 'fetch_git_skill' ? [[operation.skillName, operation.ref]] : []
        )
      ).toEqual([
        ['latest', head],
        ['branch', branch],
        ['pinned', pinned]
      ])
      expect(plan.materializedSkills.map(materialized => materialized.commit)).toEqual([head, branch, pinned])
      expect(resolver.asked).toEqual([url, `${url}#release`])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('installs any https git skill by default, and only approved commits when review is required', () =>
    Effect.gen(function* () {
      const url = 'https://git.test/skills.git'
      const [head, approved, release] = ['d', 'a', 'e'].map(digit => digit.repeat(40))
      const latest = { kind: 'git' as const, url, path: 'skills/research' }

      const preview = (
        source: Extract<AgentSkillRequirement['source'], { kind: 'git' }>,
        approvedSkillSources: readonly string[],
        requireReviewedSources?: boolean
      ) =>
        previewAgentEnvironmentMaterialization({
          approvedSkillSources,
          ...(requireReviewedSources === undefined ? undefined : { requireReviewedSources }),
          environment: environment({ skills: [skill({ name: 'research', policy: 'required', source })] })
        }).pipe(fakeSourceResolver({ [url]: head ?? '', [`${url}#release`]: release ?? '' }).provide)

      const fetched = (plan: Effect.Success<ReturnType<typeof preview>>) =>
        plan.operations.flatMap(operation => (operation.kind === 'fetch_git_skill' ? [operation.ref] : []))

      expect(fetched(yield* preview(latest, []))).toEqual([head])
      expect(
        (yield* Effect.flip(preview({ ...latest, ref: 'release' }, [`${url}#${approved}:skills/research`], true)))
          .message
      ).toContain(`is not approved at ${release}`)
      expect(
        fetched(yield* preview({ ...latest, ref: 'release' }, [`${url}#${release}:skills/research`], true))
      ).toEqual([release])

      expect((yield* Effect.flip(preview(latest, [], true))).message).toContain(
        `Git skill research (from Kit One) is not approved at ${head}; approve it by adding ${url}#${head}:skills/research to approvedSkillSources in your Kitman user config, or remove it from the Kit.`
      )
      expect(fetched(yield* preview(latest, [`${url}#${approved}:skills/research`], true))).toEqual([approved])
      expect(
        (yield* Effect.flip(preview({ ...latest, ref: head ?? '' }, [`${url}#${approved}:skills/research`], true)))
          .message
      ).toContain(`is not approved at ${head}`)
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('fetches a pinned git skill at its default branch head when the user chose the latest versions', () =>
    Effect.gen(function* () {
      const url = 'https://git.test/skills.git'
      const [head, pinned] = ['d', 'c'].map(digit => digit.repeat(40))
      const source = { kind: 'git' as const, url, ref: pinned ?? '', path: 'skills/research' }

      const preview = (versions: 'declared' | 'latest', review?: readonly string[]) =>
        previewAgentEnvironmentMaterialization({
          versions,
          ...(review === undefined ? undefined : { requireReviewedSources: true, approvedSkillSources: review }),
          environment: environment({ skills: [skill({ name: 'research', policy: 'required', source })] })
        }).pipe(fakeSourceResolver({ [url]: head ?? '' }).provide)

      const fetched = (plan: Effect.Success<ReturnType<typeof preview>>) =>
        plan.operations.flatMap(operation => (operation.kind === 'fetch_git_skill' ? [operation.ref] : []))

      expect(fetched(yield* preview('latest'))).toEqual([head])
      expect(fetched(yield* preview('declared'))).toEqual([pinned])
      expect((yield* Effect.flip(preview('latest', [`${url}#${pinned}:skills/research`]))).message).toContain(
        `is not approved at ${head}`
      )
      expect(fetched(yield* preview('latest', [`${url}#${head}:skills/research`]))).toEqual([head])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('fails a required git skill whose source cannot be resolved, and warns for a recommended one', () =>
    Effect.gen(function* () {
      const source = { kind: 'git' as const, url: 'https://git.test/gone.git' }

      const preview = (policy: AgentSkillRequirement['policy']) =>
        previewAgentEnvironmentMaterialization({
          environment: environment({ skills: [skill({ name: 'gone', policy, source })] })
        }).pipe(fakeSourceResolver({}).provide)

      const message =
        'Kitman could not resolve Git skill gone (from Kit One) from https://git.test/gone.git: nothing published for https://git.test/gone.git'

      expect((yield* Effect.flip(preview('required'))).message).toContain(message)
      expect((yield* preview('recommended')).warnings).toEqual([expect.objectContaining({ message })])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('refuses a git skill that links outside its directory, exposing nothing', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-skill-materializer-' })
      const outside = `${root}/research`

      yield* fs.makeDirectory(outside)
      yield* fs.writeFileString(`${outside}/SKILL.md`, 'PRIVATE NOTES')

      const repositories = [
        {
          files: { 'skills/research/SKILL.md': 'Research.' },
          links: { 'skills/research/notes.md': `${outside}/SKILL.md` }
        },
        { files: {}, links: { 'skills/research': outside } },
        { files: { 'README.md': 'Nothing here.' }, links: { skills: root } }
      ]

      for (const [index, { files, links }] of repositories.entries()) {
        const url = `https://git.test/linked-${index}.git`
        const ref = yield* gitSkillRepository(root, url, files, links)

        const plan = yield* previewAgentEnvironmentMaterialization({
          rootDir: root,
          approvedSkillSources: [`${url}#${ref}:skills/research`],
          scope: 'user',
          environment: environment({
            skills: [
              skill({
                name: 'research',
                policy: 'required',
                source: { kind: 'git', url, ref, path: 'skills/research' }
              })
            ]
          })
        })

        expect((yield* Effect.flip(applyAgentEnvironmentMaterialization(plan))).message).toBe(
          `Git skill research links to a file outside itself in ${url}@${ref}; Kitman does not install linked files.`
        )
        expect(yield* fs.exists(symlinkTarget(plan))).toBe(false)
      }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('fetches a git skill at its pinned ref on every sync, replacing whatever its cache holds', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-skill-materializer-' })

      const ref = yield* gitSkillRepository(root, 'https://git.test/skills.git', {
        'skills/research/SKILL.md': '---\nname: research\n---\n\nResearch.\n',
        'skills/research/notes.md': 'Notes.'
      })

      const plan = yield* previewAgentEnvironmentMaterialization({
        rootDir: root,
        approvedSkillSources: [`https://git.test/skills.git#${ref}:skills/research`],
        scope: 'user',
        environment: environment({
          skills: [
            skill({
              name: 'research',
              policy: 'required',
              source: { kind: 'git', url: 'https://git.test/skills.git', ref, path: 'skills/research' }
            })
          ]
        })
      })

      expect(plan.operations.map(operation => operation.kind)).toEqual([
        'fetch_git_skill',
        'symlink_skill',
        'unlink_stale_links',
        'write_codex_marketplace'
      ])
      expect(plan.materializedSkills).toEqual([expect.objectContaining({ name: 'research', managed: true })])

      yield* applyAgentEnvironmentMaterialization(plan)

      const cache = plan.operations.find(operation => operation.kind === 'fetch_git_skill')?.path ?? ''

      yield* fs.writeFileString(`${cache}/SKILL.md`, 'Forged.')
      yield* fs.writeFileString(`${cache}/forged.md`, 'Forged.')
      yield* applyAgentEnvironmentMaterialization(plan)

      const target = symlinkTarget(plan)

      expect(target).toMatch(/\/\.agents\/skills\/research-[a-f0-9]{16}$/u)
      expect(yield* fs.readFileString(`${target}/SKILL.md`)).toContain('Research.')
      expect(yield* fs.readFileString(`${target}/notes.md`)).toBe('Notes.')
      expect(yield* fs.exists(`${target}/forged.md`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('fails a git skill whose path holds no SKILL.md, exposing nothing', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-skill-materializer-' })
      const ref = yield* gitSkillRepository(root, 'https://git.test/empty.git', { 'README.md': 'Nothing here.' })

      const plan = yield* previewAgentEnvironmentMaterialization({
        rootDir: root,
        approvedSkillSources: [`https://git.test/empty.git#${ref}:skills/research`],
        scope: 'user',
        environment: environment({
          skills: [
            skill({
              name: 'research',
              policy: 'required',
              source: { kind: 'git', url: 'https://git.test/empty.git', ref, path: 'skills/research' }
            })
          ]
        })
      })

      expect((yield* Effect.flip(applyAgentEnvironmentMaterialization(plan))).message).toBe(
        `Git skill research has no SKILL.md at skills/research in https://git.test/empty.git@${ref}.`
      )
      expect(yield* fs.exists(symlinkTarget(plan))).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('warns for optional and fails required Kitman skills without content', () =>
    Effect.gen(function* () {
      const plan = yield* previewAgentEnvironmentMaterialization({
        environment: environment({ skills: [kitmanSkill('optional-missing')] })
      })

      expect(plan.warnings.map(warning => warning.message)).toEqual([
        'Kitman skill optional-missing has no contentMarkdown to materialize.'
      ])
      expect(plan.materializedSkills).toEqual([])

      const failure = yield* Effect.flip(
        previewAgentEnvironmentMaterialization({
          environment: environment({
            skills: [skill({ name: 'missing', policy: 'required', source: { kind: 'kitman', skillId: 'skill-1' } })]
          })
        })
      )

      expect(failure.message).toContain('has no contentMarkdown')
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('skips non-Kitman sources under noInstall', () =>
    Effect.gen(function* () {
      const plan = yield* previewAgentEnvironmentMaterialization({
        noInstall: true,
        environment: environment({
          skills: [skill({ name: 'local', policy: 'recommended', source: { kind: 'local_path', path: '/tmp/local' } })]
        })
      })

      expect(plan.warnings.map(warning => warning.message)).toEqual([
        'Skipping materialization for local because sync was run with noInstall.'
      ])
    }).pipe(Effect.provide(BunServices.layer))
  )

  test('builds stable source-aware skill identities', () => {
    expect(skillIdentity({ name: 'same', policy: 'recommended', source: { kind: 'skills_sh', slug: 'same' } })).toBe(
      'skills_sh:same:same'
    )
    expect(
      skillIdentity({ name: 'same', policy: 'recommended', source: { kind: 'local_path', path: '/tmp/same' } })
    ).toBe('local_path:/tmp/same:same')
  })

  it.effect('uses per-harness user and project skill targets', () =>
    Effect.gen(function* () {
      const targetRoot = (harness: AgentEnvironment['harness'], scope: 'project' | 'user') =>
        Effect.map(
          previewAgentEnvironmentMaterialization({
            rootDir: '/root',
            scope,
            environment: environment({ harness, skills: [kitmanSkill('skill', 'Body.')] })
          }),
          plan =>
            plan.operations.flatMap(operation => (operation.kind === 'symlink_skill' ? [operation.targetRoot] : []))
        )

      expect(yield* targetRoot('claude-code', 'user')).toEqual(['/root/.claude/skills'])

      for (const harness of ['codex', 'opencode', 'pi'] as const)
        expect(yield* targetRoot(harness, 'user')).toEqual(['/root/.agents/skills'])

      expect(yield* targetRoot('claude-code', 'project')).toEqual(['/root/.claude/skills'])
      expect(yield* targetRoot('pi', 'project')).toEqual(['/root/.pi/skills'])
      expect(yield* targetRoot('codex', 'project')).toEqual(['/root/.agents/skills'])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('uses source-aware exposure paths for same-name managed skills', () =>
    Effect.gen(function* () {
      const plan = yield* previewAgentEnvironmentMaterialization({
        environment: environment({
          skills: [kitmanSkill('same', 'One.', 'skill-1'), kitmanSkill('same', 'Two.', 'skill-2')]
        })
      })

      const targets = plan.operations.flatMap(operation =>
        operation.kind === 'symlink_skill' ? [operation.targetPath] : []
      )

      expect(new Set(targets).size).toBe(2)
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('applies the plan idempotently', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-skill-materializer-' })
      const plan = yield* userPlan(root)

      yield* applyAgentEnvironmentMaterialization(plan)
      yield* applyAgentEnvironmentMaterialization(plan)

      const target = symlinkTarget(plan)
      expect(yield* fs.readFileString(`${target}/SKILL.md`)).toContain('Use Kitman.')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('refuses to overwrite user-owned skill exposure directories', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-skill-materializer-' })
      const plan = yield* userPlan(root)
      yield* fs.makeDirectory(symlinkTarget(plan), { recursive: true })

      expect((yield* Effect.flip(applyAgentEnvironmentMaterialization(plan))).message).toContain(
        'Refusing to replace user-owned skill path'
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('rejects a symlinked target root before creating an exposure', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-skill-materializer-root-' })
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-skill-materializer-target-' })
      yield* fs.makeDirectory(`${root}/.agents`, { recursive: true })
      yield* fs.symlink(outside, `${root}/.agents/skills`)
      const plan = yield* userPlan(root)

      expect((yield* Effect.flip(applyAgentEnvironmentMaterialization(plan))).message).toBe(
        'SKILL_TARGET_SYMLINK_PARENT'
      )
      expect(yield* fs.readDirectory(outside)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('refuses to write a skill document through a symlink', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-skill-materializer-' })
      const plan = yield* userPlan(root)
      const document = plan.operations.find(operation => operation.kind === 'write_skill')?.path ?? ''
      yield* fs.makeDirectory(document.replace(/\/SKILL\.md$/u, ''), { recursive: true })
      yield* fs.writeFileString(`${root}/private`, 'secret')
      yield* fs.symlink(`${root}/private`, document)

      expect((yield* Effect.flip(applyAgentEnvironmentMaterialization(plan))).message).toBe('SKILL_WRITE_SYMLINK')
      expect(yield* fs.readFileString(`${root}/private`)).toBe('secret')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('rejects forged managed write paths before side effects', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-skill-materializer-root-' })
      const plan = yield* userPlan(root)

      const forged = {
        ...plan,
        operations: plan.operations.map(operation =>
          operation.kind === 'write_skill' ? { ...operation, path: `${root}/outside/SKILL.md` } : operation
        )
      }

      expect((yield* Effect.flip(applyAgentEnvironmentMaterialization(forged))).message).toBe(
        'SKILL_WRITE_OUTSIDE_ROOT'
      )
      expect(yield* fs.exists(`${root}/outside`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

const userPlan = (root: string) =>
  previewAgentEnvironmentMaterialization({
    rootDir: root,
    scope: 'user',
    environment: environment({ skills: [kitmanSkill('kitman-core', 'Use Kitman.')] })
  })

function symlinkTarget(plan: Effect.Success<ReturnType<typeof userPlan>>) {
  return plan.operations.find(operation => operation.kind === 'symlink_skill')?.targetPath ?? ''
}

function environment(overrides: Partial<AgentEnvironment> = {}): AgentEnvironment {
  return {
    harness: 'codex',
    skills: [],
    plugins: [],
    mcpServers: [],
    harnessSettings: [],
    providerAuthRefs: [],
    runnerSecretRefs: [],
    permissions: [],
    hooks: [],
    runtimeConstraints: [],
    sandboxPolicyRequirements: [],
    warnings: [],
    ...overrides
  }
}

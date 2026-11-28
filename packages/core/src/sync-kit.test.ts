import { guard } from './schema'
import { describe, expect, test } from 'vitest'
import {
  isSyncKitHashValid,
  isSyncKitSafe,
  SyncKit,
  resolveSyncKit,
  type SyncKitActiveKit,
  type SyncKitModelContribution
} from './sync-kit'

const hash = 'a'.repeat(64)

function activeKit(overrides: Partial<SyncKitActiveKit> = {}): SyncKitActiveKit {
  return {
    kit: {
      kitId: 'kit-implementation',
      kitRef: 'kits/implementation',
      version: '1.2.0',
      sha256: hash
    },
    activation: {
      activationId: 'activation-implementation',
      activationType: 'team_attachment'
    },
    gates: [],
    ...overrides
  }
}

function model(modelRef: string, policy: SyncKitModelContribution['policy'] = 'required') {
  return { providerRef: 'openai', modelRef, profileRef: 'coding', policy }
}

function precedenceKit(
  kitId: string,
  kitRef: string,
  precedence: number,
  gates: SyncKitActiveKit['gates']
): SyncKitActiveKit {
  return activeKit({
    kit: { kitId, kitRef, version: '1.0.0', sha256: hash, precedence },
    gates
  })
}

function buildBinding(result: ReturnType<typeof resolveSyncKit>) {
  const binding = result.bindings.find(item => item.gate === 'build')
  expect(binding).toBeDefined()

  if (binding === undefined) throw new Error('Expected build Sync Kit binding')

  return binding
}

describe('Sync Kit resolution', () => {
  test('selects the higher-precedence conflicting recommended model', () => {
    const result = resolveSyncKit({
      activeKits: [
        precedenceKit('kit-model-high', 'kits/model-high', 20, [
          { gate: 'build', model: model('high-model', 'recommended') }
        ]),
        precedenceKit('kit-model-low', 'kits/model-low', 10, [
          { gate: 'build', model: model('low-model', 'recommended') }
        ])
      ]
    })

    const binding = buildBinding(result)
    expect(binding.model).toMatchObject({ modelRef: 'high-model', policy: 'recommended' })
    expect(binding.model?.contributedBy).toEqual([expect.objectContaining({ kitRef: 'kits/model-high' })])
  })

  test('selects the higher-precedence conflicting recommended skill', () => {
    const result = resolveSyncKit({
      activeKits: [
        precedenceKit('kit-skill-high', 'kits/skill-high', 20, [
          {
            gate: 'build',
            skills: [
              {
                name: 'shared-skill',
                policy: 'recommended',
                source: { kind: 'skills_sh', slug: 'high-skill', version: '2.0.0' }
              }
            ]
          }
        ]),
        precedenceKit('kit-skill-low', 'kits/skill-low', 10, [
          {
            gate: 'build',
            skills: [
              {
                name: 'shared-skill',
                policy: 'recommended',
                source: { kind: 'skills_sh', slug: 'low-skill', version: '1.0.0' }
              }
            ]
          }
        ])
      ]
    })

    const binding = buildBinding(result)
    expect(binding.skills).toEqual([
      expect.objectContaining({
        name: 'shared-skill',
        sourceRef: 'skills_sh:high-skill@2.0.0',
        policy: 'recommended',
        contributedBy: [expect.objectContaining({ kitRef: 'kits/skill-high' })]
      })
    ])
  })

  test('selects the higher-precedence conflicting recommended MCP server', () => {
    const result = resolveSyncKit({
      activeKits: [
        precedenceKit('kit-mcp-high', 'kits/mcp-high', 20, [
          {
            gate: 'build',
            mcpServers: [
              {
                name: 'shared-mcp',
                policy: 'recommended',
                transport: { kind: 'stdio', command: 'high-mcp' }
              }
            ]
          }
        ]),
        precedenceKit('kit-mcp-low', 'kits/mcp-low', 10, [
          {
            gate: 'build',
            mcpServers: [
              {
                name: 'shared-mcp',
                policy: 'recommended',
                transport: { kind: 'stdio', command: 'low-mcp' }
              }
            ]
          }
        ])
      ]
    })

    const binding = buildBinding(result)
    expect(binding.mcpServers).toEqual([
      expect.objectContaining({
        name: 'shared-mcp',
        policy: 'recommended',
        contributedBy: [expect.objectContaining({ kitRef: 'kits/mcp-high' })]
      })
    ])
  })

  test('selects the higher-precedence conflicting recommended sandbox', () => {
    const result = resolveSyncKit({
      activeKits: [
        precedenceKit('kit-sandbox-high', 'kits/sandbox-high', 20, [
          {
            gate: 'build',
            sandbox: {
              allowedBackends: ['srt'],
              preferredBackend: 'srt',
              reusePolicy: 'none',
              policy: 'recommended'
            }
          }
        ]),
        precedenceKit('kit-sandbox-low', 'kits/sandbox-low', 10, [
          {
            gate: 'build',
            sandbox: {
              allowedBackends: ['docker'],
              preferredBackend: 'docker',
              reusePolicy: 'safe-cache',
              policy: 'recommended'
            }
          }
        ])
      ]
    })

    const binding = buildBinding(result)
    expect(binding.sandbox).toMatchObject({
      allowedBackends: ['srt'],
      preferredBackend: 'srt',
      reusePolicy: 'none',
      policy: 'recommended',
      contributedBy: [expect.objectContaining({ kitRef: 'kits/sandbox-high' })]
    })
  })

  test('required contributions win over later recommendations without importing their source', () => {
    const result = resolveSyncKit({
      activeKits: [
        precedenceKit('kit-recommended', 'kits/recommended', 20, [
          {
            gate: 'build',
            model: model('recommended-model', 'recommended'),
            skills: [
              {
                name: 'shared-skill',
                policy: 'recommended',
                source: { kind: 'skills_sh', slug: 'recommended-skill', version: '1.0.0' }
              }
            ],
            mcpServers: [
              {
                name: 'shared-mcp',
                policy: 'recommended',
                transport: { kind: 'stdio', command: 'recommended-mcp' }
              }
            ],
            sandbox: {
              allowedBackends: ['docker'],
              preferredBackend: 'docker',
              reusePolicy: 'safe-cache',
              policy: 'recommended'
            }
          }
        ]),
        precedenceKit('kit-required', 'kits/required', 10, [
          {
            gate: 'build',
            model: model('required-model'),
            skills: [
              {
                name: 'shared-skill',
                policy: 'required',
                source: { kind: 'skills_sh', slug: 'required-skill', version: '1.0.0' }
              }
            ],
            mcpServers: [
              {
                name: 'shared-mcp',
                policy: 'required',
                transport: { kind: 'stdio', command: 'required-mcp' }
              }
            ],
            sandbox: {
              allowedBackends: ['docker', 'srt'],
              preferredBackend: 'srt',
              reusePolicy: 'warm-workspace',
              policy: 'required'
            }
          }
        ])
      ]
    })

    const binding = buildBinding(result)
    expect(binding.model).toMatchObject({ modelRef: 'required-model', policy: 'required' })
    expect(binding.model?.contributedBy).toEqual([expect.objectContaining({ kitRef: 'kits/required' })])
    expect(binding.skills[0]).toMatchObject({
      sourceRef: 'skills_sh:required-skill@1.0.0',
      policy: 'required',
      contributedBy: [expect.objectContaining({ kitRef: 'kits/required' })]
    })
    expect(binding.mcpServers[0]?.contributedBy).toEqual([expect.objectContaining({ kitRef: 'kits/required' })])
    expect(binding.sandbox).toMatchObject({
      allowedBackends: ['docker', 'srt'],
      preferredBackend: 'srt',
      reusePolicy: 'warm-workspace',
      policy: 'required',
      contributedBy: [expect.objectContaining({ kitRef: 'kits/required' })]
    })
  })

  test('required contributions replace earlier recommendations without being constrained by them', () => {
    const result = resolveSyncKit({
      activeKits: [
        precedenceKit('kit-required', 'kits/required-later', 20, [
          {
            gate: 'build',
            model: model('required-model'),
            skills: [
              {
                name: 'shared-skill',
                policy: 'required',
                source: { kind: 'skills_sh', slug: 'required-skill', version: '1.0.0' }
              }
            ],
            mcpServers: [
              {
                name: 'shared-mcp',
                policy: 'required',
                transport: { kind: 'stdio', command: 'required-mcp' }
              }
            ],
            sandbox: {
              allowedBackends: ['docker', 'srt'],
              preferredBackend: 'srt',
              reusePolicy: 'warm-workspace',
              policy: 'required'
            }
          }
        ]),
        precedenceKit('kit-recommended', 'kits/recommended-earlier', 10, [
          {
            gate: 'build',
            model: model('recommended-model', 'recommended'),
            skills: [
              {
                name: 'shared-skill',
                policy: 'recommended',
                source: { kind: 'skills_sh', slug: 'recommended-skill', version: '1.0.0' }
              }
            ],
            mcpServers: [
              {
                name: 'shared-mcp',
                policy: 'recommended',
                transport: { kind: 'stdio', command: 'recommended-mcp' }
              }
            ],
            sandbox: {
              allowedBackends: ['docker'],
              preferredBackend: 'docker',
              reusePolicy: 'safe-cache',
              policy: 'recommended'
            }
          }
        ])
      ]
    })

    const binding = buildBinding(result)
    expect(binding.model).toMatchObject({ modelRef: 'required-model', policy: 'required' })
    expect(binding.model?.contributedBy).toEqual([expect.objectContaining({ kitRef: 'kits/required-later' })])
    expect(binding.skills[0]).toMatchObject({
      sourceRef: 'skills_sh:required-skill@1.0.0',
      policy: 'required',
      contributedBy: [expect.objectContaining({ kitRef: 'kits/required-later' })]
    })
    expect(binding.mcpServers[0]?.contributedBy).toEqual([expect.objectContaining({ kitRef: 'kits/required-later' })])
    expect(binding.sandbox).toMatchObject({
      allowedBackends: ['docker', 'srt'],
      preferredBackend: 'srt',
      reusePolicy: 'warm-workspace',
      policy: 'required',
      contributedBy: [expect.objectContaining({ kitRef: 'kits/required-later' })]
    })
  })

  test('intersects compatible required sandboxes and blocks disjoint required sandboxes', () => {
    const compatible = resolveSyncKit({
      activeKits: [
        precedenceKit('kit-required-high', 'kits/required-high', 20, [
          {
            gate: 'build',
            sandbox: {
              allowedBackends: ['docker'],
              preferredBackend: 'docker',
              reusePolicy: 'none',
              policy: 'required'
            }
          }
        ]),
        precedenceKit('kit-required-low', 'kits/required-low', 10, [
          {
            gate: 'build',
            sandbox: {
              allowedBackends: ['docker', 'srt'],
              preferredBackend: 'srt',
              reusePolicy: 'safe-cache',
              policy: 'required'
            }
          }
        ])
      ]
    })

    const disjoint = resolveSyncKit({
      activeKits: [
        precedenceKit('kit-disjoint-high', 'kits/disjoint-high', 20, [
          {
            gate: 'build',
            sandbox: {
              allowedBackends: ['srt'],
              preferredBackend: 'srt',
              reusePolicy: 'safe-cache',
              policy: 'required'
            }
          }
        ]),
        precedenceKit('kit-disjoint-low', 'kits/disjoint-low', 10, [
          {
            gate: 'build',
            sandbox: {
              allowedBackends: ['docker'],
              preferredBackend: 'docker',
              reusePolicy: 'safe-cache',
              policy: 'required'
            }
          }
        ])
      ]
    })

    expect(compatible.status).toBe('ready')
    expect(compatible.bindings[0]?.sandbox).toMatchObject({
      allowedBackends: ['docker'],
      preferredBackend: 'docker',
      reusePolicy: 'none',
      policy: 'required',
      contributedBy: [
        expect.objectContaining({ kitRef: 'kits/required-high' }),
        expect.objectContaining({ kitRef: 'kits/required-low' })
      ]
    })
    expect(disjoint.status).toBe('blocked')
    expect(disjoint.bindings).toEqual([])
    expect(disjoint.blockers).toEqual([expect.stringContaining('sync_kit_conflict:sandbox:build')])
  })

  test('merges identical same-policy values but excludes a lower-priority mixed-policy recommendation', () => {
    const identical = resolveSyncKit({
      activeKits: [
        precedenceKit('kit-required-high', 'kits/required-high', 20, [{ gate: 'build', model: model('same-model') }]),
        precedenceKit('kit-required-low', 'kits/required-low', 10, [{ gate: 'build', model: model('same-model') }])
      ]
    })

    const mixed = resolveSyncKit({
      activeKits: [
        precedenceKit('kit-recommended-high', 'kits/recommended-high', 20, [
          { gate: 'build', model: model('same-model', 'recommended') }
        ]),
        precedenceKit('kit-required-low', 'kits/required-low', 10, [{ gate: 'build', model: model('same-model') }])
      ]
    })

    expect(buildBinding(identical).model?.contributedBy).toHaveLength(2)
    expect(buildBinding(mixed).model?.contributedBy).toEqual([expect.objectContaining({ kitRef: 'kits/required-low' })])
  })

  test('keeps precedence resolution hashes stable across active Kit input order', () => {
    const low = precedenceKit('kit-hash-low', 'kits/hash-low', 10, [
      { gate: 'build', model: model('low-model', 'recommended') },
      {
        gate: 'build',
        skills: [
          {
            name: 'hash-skill',
            policy: 'recommended',
            source: { kind: 'skills_sh', slug: 'hash-low-skill', version: '1.0.0' }
          }
        ]
      }
    ])

    const high = precedenceKit('kit-hash-high', 'kits/hash-high', 20, [
      { gate: 'build', model: model('high-model', 'recommended') },
      {
        gate: 'build',
        skills: [
          {
            name: 'hash-skill',
            policy: 'recommended',
            source: { kind: 'skills_sh', slug: 'hash-high-skill', version: '1.0.0' }
          }
        ]
      }
    ])

    const forward = resolveSyncKit({ activeKits: [low, high] })
    const reversed = resolveSyncKit({ activeKits: [high, low] })

    expect(forward.syncKitHash).toBe(reversed.syncKitHash)
    expect(isSyncKitHashValid(forward)).toBe(true)
    expect(buildBinding(forward).model?.modelRef).toBe('high-model')
    expect(buildBinding(forward).skills[0]?.sourceRef).toBe('skills_sh:hash-high-skill@1.0.0')
  })

  test('resolves per-gate harness/model and source-attributed skill and MCP contributions', () => {
    const result = resolveSyncKit({
      defaultHarness: 'codex',
      activeKits: [
        activeKit({
          gates: [
            {
              gate: 'build',
              participant: 'implementation',
              explanation: 'Implementation Kit supplies the coding runtime.',
              harness: { id: 'flue', policy: 'required' },
              model: model('claude-sonnet-4.5'),
              skills: [
                {
                  name: 'tdd',
                  policy: 'required',
                  source: { kind: 'skills_sh', slug: 'test-driven-development', version: '1.0.0' }
                }
              ],
              mcpServers: [
                {
                  name: 'kitman',
                  policy: 'required',
                  transport: { kind: 'stdio', command: 'kitman', args: ['mcp'] }
                }
              ]
            }
          ]
        }),
        activeKit({
          kit: { kitId: 'kit-review', kitRef: 'kits/review', version: '3.0.0', sha256: 'b'.repeat(64) },
          activation: { activationId: 'activation-review', activationType: 'workspace_default' },
          gates: [
            {
              gate: 'review',
              participant: 'reviewer',
              explanation: 'Review Kit supplies independent review.',
              harness: { id: 'codex', policy: 'required' },
              model: model('gpt-5.5'),
              skills: [
                {
                  name: 'code-review-and-quality',
                  policy: 'required',
                  source: { kind: 'kitman', name: 'code-review-and-quality', contentMarkdown: 'Review safely.' }
                }
              ]
            }
          ]
        })
      ]
    })

    expect(result.status).toBe('ready')
    expect(result.blockers).toEqual([])
    expect(result.syncKitHash).toMatch(/^[a-f0-9]{64}$/)
    expect(result.kitRefs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kitId: 'kit-implementation', version: '1.2.0', sha256: hash }),
        expect.objectContaining({ kitId: 'kit-review', activationId: 'activation-review' })
      ])
    )
    expect(result.bindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          gate: 'build',
          participant: 'implementation',
          harness: expect.objectContaining({ id: 'flue' }),
          model: expect.objectContaining({ modelRef: 'claude-sonnet-4.5' }),
          skills: [
            expect.objectContaining({
              name: 'tdd',
              contributedBy: [expect.objectContaining({ kitRef: 'kits/implementation' })]
            })
          ],
          mcpServers: [
            expect.objectContaining({
              name: 'kitman',
              contributedBy: [expect.objectContaining({ kitRef: 'kits/implementation' })]
            })
          ],
          explanations: expect.arrayContaining(['Implementation Kit supplies the coding runtime.'])
        }),
        expect.objectContaining({
          gate: 'review',
          participant: 'reviewer',
          harness: expect.objectContaining({ id: 'codex' }),
          model: expect.objectContaining({ modelRef: 'gpt-5.5' })
        })
      ])
    )
    expect(guard(SyncKit)(result)).toBe(true)
    expect(JSON.stringify(result)).not.toContain('secret')
  })

  test('retains every compatible Kit contribution on a resolved binding', () => {
    const skill = {
      name: 'shared-skill',
      policy: 'recommended' as const,
      source: { kind: 'skills_sh' as const, slug: 'shared-skill', version: '1.0.0' }
    }

    const result = resolveSyncKit({
      activeKits: [
        activeKit({ gates: [{ gate: 'build', skills: [skill], explanation: 'First source.' }] }),
        activeKit({
          kit: { kitId: 'kit-second', kitRef: 'kits/second', version: '1.0.0', sha256: 'b'.repeat(64) },
          gates: [{ gate: 'build', skills: [skill], explanation: 'Second source.' }]
        })
      ]
    })

    expect(result.status).toBe('ready')
    expect(result.bindings[0]?.skills[0]?.contributedBy).toHaveLength(2)
    expect(result.bindings[0]?.explanations).toEqual(expect.arrayContaining(['First source.', 'Second source.']))
  })

  test('fails closed with both source refs for conflicting required contributions', () => {
    const result = resolveSyncKit({
      activeKits: [
        activeKit({
          gates: [{ gate: 'build', model: model('gpt-5.5'), explanation: 'Build model.' }]
        }),
        activeKit({
          kit: { kitId: 'kit-other', kitRef: 'kits/other', version: '1.0.0', sha256: 'c'.repeat(64) },
          gates: [{ gate: 'build', model: model('claude-sonnet-4.5'), explanation: 'Other model.' }]
        })
      ]
    })

    expect(result.status).toBe('blocked')
    expect(result.blockers).toEqual(
      expect.arrayContaining([
        expect.stringContaining('sync_kit_conflict:model:build'),
        expect.stringContaining('kits/implementation@1.2.0'),
        expect.stringContaining('kits/other@1.0.0')
      ])
    )
    expect(result.bindings).toEqual([])
  })

  test('attributes command, delivery, and exact provider auth refs to their supplying Kit', () => {
    const result = resolveSyncKit({
      activeKits: [
        activeKit({
          gates: [
            {
              gate: 'ship',
              explanation: 'Delivery Kit supplies closeout policy.',
              commandProfile: { ref: 'kitman/delivery@1', sha256: 'c'.repeat(64), policy: 'required' },
              deliveryPolicy: { ref: 'review-ready-no-merge', sha256: 'd'.repeat(64), policy: 'required' },
              agentEnvironment: {
                providerAuthRefs: [
                  { provider: 'openai', policy: 'required', kind: 'existing_harness_login' },
                  { provider: 'anthropic', policy: 'required', kind: 'managed_oauth' }
                ],
                runnerSecretRefs: [
                  { name: 'DEPLOY_TOKEN', policy: 'required', source: { kind: 'env', envName: 'DEPLOY_TOKEN' } }
                ]
              }
            }
          ]
        })
      ]
    })

    const binding = result.bindings.find(candidate => candidate.gate === 'ship')
    expect(binding?.commandProfile?.contributedBy).toEqual([
      expect.objectContaining({ kitRef: 'kits/implementation', version: '1.2.0' })
    ])
    expect(binding?.deliveryPolicy?.contributedBy).toEqual([
      expect.objectContaining({ kitRef: 'kits/implementation', version: '1.2.0' })
    ])
    expect(binding?.providerAuthRefs.map(item => item.name)).toEqual([
      'anthropic:managed_oauth:managed',
      'openai:existing_harness_login:default'
    ])
    expect(binding?.runnerSecretRefs.map(item => item.name)).toEqual(['DEPLOY_TOKEN'])
    expect(guard(SyncKit)(result)).toBe(true)
    expect(isSyncKitSafe(result)).toBe(true)
  })

  test('keeps resolution hashes stable across input order and changes them when bindings change', () => {
    const first = activeKit({ gates: [{ gate: 'build', model: model('gpt-5.5'), explanation: 'Build model.' }] })

    const second = activeKit({
      kit: { kitId: 'kit-second', kitRef: 'kits/second', version: '1.0.0', sha256: 'b'.repeat(64) },
      gates: [{ gate: 'review', model: model('gpt-5.5'), explanation: 'Review model.' }]
    })

    const resolved = resolveSyncKit({ activeKits: [first, second] })
    const reversed = resolveSyncKit({ activeKits: [second, first] })

    const changed = resolveSyncKit({
      activeKits: [first, { ...second, gates: [{ gate: 'review', model: model('claude-sonnet-4.5') }] }]
    })

    expect(isSyncKitHashValid(resolved)).toBe(true)
    expect(resolved.syncKitHash).toBe(reversed.syncKitHash)
    expect(changed.syncKitHash).not.toBe(resolved.syncKitHash)
  })

  test('fails closed for invalid pinned command and delivery references', () => {
    const result = resolveSyncKit({
      activeKits: [
        activeKit({
          gates: [
            {
              gate: 'ship',
              commandProfile: { ref: 'kitman/delivery', sha256: 'not-a-hash', policy: 'required' },
              deliveryPolicy: { ref: 'kitman/delivery', sha256: 'also-not-a-hash', policy: 'required' }
            }
          ]
        })
      ]
    })

    expect(result.status).toBe('blocked')
    expect(result.bindings).toEqual([])
    expect(result.blockers).toEqual(
      expect.arrayContaining([
        'sync_kit_invalid_command_hash:kit-implementation',
        'sync_kit_invalid_delivery_hash:kit-implementation'
      ])
    )
  })

  test('blocks unpinned or incompatible active Kits with bounded safe diagnostics', () => {
    const result = resolveSyncKit({
      defaultHarness: 'codex',
      activeKits: [
        activeKit({
          kit: { kitId: 'kit-unpinned', kitRef: 'kits/unpinned' },
          compatibleHarnesses: ['flue'],
          gates: [
            {
              gate: 'build',
              harness: { id: 'codex', policy: 'required' },
              explanation: 'Do not expose /home/runner or Bearer sk-secret123456.'
            }
          ]
        })
      ]
    })

    expect(result.status).toBe('blocked')
    expect(result.blockers).toEqual(
      expect.arrayContaining(['sync_kit_unpinned:kit-unpinned', 'sync_kit_incompatible_harness:kit-unpinned:codex'])
    )
    expect(JSON.stringify(result)).not.toContain('/home/runner')
    expect(JSON.stringify(result)).not.toContain('sk-secret123456')
    expect(result.blockers.every(item => item.length <= 240)).toBe(true)
  })
})

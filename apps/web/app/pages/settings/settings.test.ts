import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const source = readFileSync(new URL('./[[section]].vue', import.meta.url), 'utf8')

const generalSource = readFileSync(new URL('../../components/settings/WorkspaceGeneral.vue', import.meta.url), 'utf8')

describe('Settings delivery health', () => {
  test('shows fail-closed provider health dimensions and authorized repair controls', () => {
    for (const label of [
      'Connection',
      'Credential',
      'Webhook',
      'Repository binding',
      'Provider freshness',
      'Provider quota',
      'Dead-letter state'
    ]) {
      expect(source).toContain(`<dt>${label}</dt>`)
    }

    expect(source).toContain('v-if="workspaceAdmin && row.connection.status !== \'disconnected\'" label="Test"')
  })
})

describe('Settings team delivery', () => {
  test('shows and edits whether agents must state a Task’s scope', () => {
    expect(source).toContain("<dt>Agents must state a Task's scope</dt>")
    expect(source).toMatch(
      /<USwitch\s+v-model="deliveryDraft\.agentsStateScope"\s+label="Agents must state a Task's scope"/
    )
  })
})

describe('Settings harness sync', () => {
  const css = readFileSync(new URL('../../assets/css/main.css', import.meta.url), 'utf8')

  const harnessSync = readFileSync(new URL('../../components/settings/HarnessSync.vue', import.meta.url), 'utf8')

  test('the settings page renders the harness sync section', () => {
    expect(source).toMatch(/<template v-if="section.id === 'harness-sync'">\s*<SettingsHarnessSync \/>/)
  })

  test('the intro spans the content width and is left-aligned', () => {
    const classNames = harnessSync.match(/<p class="([^"]+)">\s*<code>kitman sync<\/code> sets up each Harness/)?.[1]

    expect(classNames).toBeDefined()

    for (const className of classNames?.split(/\s+/) ?? []) {
      const rule = css.match(new RegExp(`^\\.${className}\\s*\\{([^}]*)\\}`, 'm'))?.[1]

      expect(rule).toBeDefined()
      expect(rule).not.toMatch(/text-align:\s*right/)
      expect(rule).not.toMatch(/max-width:\s*(?!none)/)
    }
  })

  test('each command is shown as a code block whose copy button copies that command', () => {
    expect(harnessSync).toContain(`command: 'kitman sync' }`)
    expect(harnessSync).toContain(`command: 'kitman sync --harness codex' }`)
    expect(harnessSync).toMatch(
      /<pre><code>\{\{ row\.command \}\}<\/code><\/pre>\s*<UButton[^>]*label="Copy"[^>]*@click="copy\(row\.command\)"/
    )
    expect(harnessSync).toContain('useClipboard()')
  })
})

describe('Settings role display', () => {
  test('shows the role once, in the General section, and not in the page header', () => {
    expect(source.match(/roleLabel"/g)).toEqual(['roleLabel"'])
    expect(source).toMatch(
      /<template v-if="section.id === 'general'">\s*<SettingsWorkspaceGeneral[^>]*:role-label="roleLabel"/
    )
    expect(generalSource.match(/\{\{ roleLabel \}\}/g)).toEqual(['{{ roleLabel }}'])
    const header = source.match(/<header class="kitman-page-heading">[\s\S]*?<\/header>/)?.[0]
    expect(header).toBeDefined()
    expect(header).not.toContain('roleLabel')
  })
})

describe('Settings preferences', () => {
  test('the single-key switch says what it does before what turning it off leaves', () => {
    expect(source).toContain(
      ':description="`Letters and ? run shortcuts from the keyboard. Off, only ${paletteKeys} and Esc work, so typing never triggers anything by accident.`"'
    )
  })
})

describe('Settings notifications', () => {
  test('edits each notification preference in place rather than in a separate mode', () => {
    expect(source).toMatch(/<SettingsNotificationPreferences\s/)
    expect(source).not.toContain('Edit notifications')
  })
})

describe('Settings model routing', () => {
  const sectionsSource = readFileSync(new URL('../../utils/settings-sections.ts', import.meta.url), 'utf8')

  const modelRoutingSource = readFileSync(
    new URL('../../components/settings/WorkspaceModelRouting.vue', import.meta.url),
    'utf8'
  )

  test('registers and wires the model-routing workspace settings section', () => {
    expect(sectionsSource).toContain("section('model-routing', 'Model routing', 'i-lucide-cpu')")
    expect(source).toMatch(/<template v-if="section\.id === 'model-routing'">\s*<SettingsWorkspaceModelRouting/)
  })

  test('renders posture selector, cross-vendor review toggle, harness/model toggles, custom model form, and preview matrix', () => {
    expect(modelRoutingSource).toContain('useWorkspaceModelRoutingQuery')
    expect(modelRoutingSource).toContain('useWorkspaceUpdateMutation')
    expect(modelRoutingSource).toContain('v-model="posture"')
    expect(modelRoutingSource).toContain('v-model="crossVendorReview"')
    expect(modelRoutingSource).toContain('Add custom model')
    expect(modelRoutingSource).toContain('Live routing preview')
  })
})

import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const placeholders = (path: string) =>
  [...readFileSync(new URL(`./${path}`, import.meta.url), 'utf8').matchAll(/\splaceholder="([^"]*)"/g)].map(
    ([, text]) => text
  )

describe('example placeholders', () => {
  test.each([
    ['components/settings/Secrets.vue', ['e.g. GRAFANA_TOKEN', 'e.g. api.example.com, *.example.net']],
    ['components/settings/ApprovedVerifications.vue', ['e.g. test', 'e.g. bun run test']],
    ['components/settings/StandingConstraints.vue', ['e.g. rule:protected_paths:db/migrations/released/**']],
    ['components/settings/DeployBindings.vue', ['e.g. @acme/loops']],
    ['components/settings/NetworkHosts.vue', ['e.g. github.com, example.com:8443 or *.example.com']],
    ['pages/runners.vue', ['e.g. Platform build runner', 'e.g. linux, build']],
    ['components/onboarding/Flow.vue', ['e.g. ana@example.com, jonas@example.com']],
    ['components/teams/TeamCreateModal.vue', ['e.g. Platform']],
    ['components/teams/TriageRuleEditor.vue', ['e.g. Security reports to SEC', 'e.g. security']],
    ['components/initiatives/InitiativeCreateModal.vue', ['e.g. Grow self-serve revenue']],
    ['components/projects/ProjectCreateModal.vue', ['e.g. Self-serve onboarding']],
    [
      'components/runs/RunReviewView.vue',
      [
        'e.g. Show given-up deliveries on the Task timeline, not only in the log.',
        'e.g. Why per delivery and not per endpoint?'
      ]
    ],
    ['components/runs/RunSteerBox.vue', ['e.g. Keep the public API unchanged']],
    ['components/runs/RunIntentPanel.vue', ['e.g. Keep the public API unchanged']],
    [
      'components/runs/NewRunDialog.vue',
      [
        'e.g. Make webhook retries visible on the Task timeline. Or name a Task: PLA-142',
        'e.g. Keep the public API unchanged'
      ]
    ],
    ['components/runs/RunCloseModal.vue', ['e.g. Merged by hand in !512']],
    ['components/runs/RunFileViewer.vue', ['e.g. Shows an API token']]
  ] as const)('%s marks its examples with "e.g."', (path, expected) => {
    expect(placeholders(path)).toEqual(expect.arrayContaining([...expected]))
  })

  test.each(['components/onboarding/ForgeTokenConnect.vue', 'pages/settings/[[section]].vue'])(
    '%s marks the forge address example with "e.g."',
    path => {
      expect(readFileSync(new URL(`./${path}`, import.meta.url), 'utf8')).toMatch(/`e\.g\. \$\{/)
    }
  )
})

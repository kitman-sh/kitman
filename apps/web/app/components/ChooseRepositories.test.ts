import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const source = readFileSync(new URL('./ChooseRepositories.vue', import.meta.url), 'utf8')

const flow = readFileSync(new URL('./onboarding/Flow.vue', import.meta.url), 'utf8')

const settings = readFileSync(new URL('../pages/settings/[[section]].vue', import.meta.url), 'utf8')

describe('Choose repositories', () => {
  test("lists the connection's repositories page by page, each with a checkbox, keeping bound ones as they are", () => {
    expect(source).toContain('.listForgeRepositories(workspaceId.value, requested, page)')
    expect(source).toContain('<UCheckbox')
    expect(source).toContain(
      ':disabled="repository.bound || coveringGroup(repository.fullPath, chosenGroups) !== undefined"'
    )
    expect(source).toContain('<li v-for="repository in pager.items"')
    expect(source).toContain('aria-label="Repository pages"')
    expect(source).toContain('@click="showNextPage"')
  })

  test('says what binding does, searches every page on request, and keeps the bind button in view', () => {
    expect(source).toContain('Kitman works only in the repositories you bind')
    expect(source).toContain('aria-label="Search"')
    expect(source).toContain('@click="loadAll"')
    expect(source).toContain('<form class="kitman-choice-save"')
    expect(source).toMatch(/\.kitman-choice-save \{\s*position: sticky;\s*bottom: 0;/u)
  })

  test('binds the chosen repositories into the Workspace or one Team', () => {
    expect(source).toContain('.bindForgeRepositories(workspaceId.value, connectionId.value, {')
    expect(source).toContain("emit('bound', bound)")
  })

  test('loads the first page as soon as a connection is picked, even when the connections were already cached', () => {
    expect(source).toMatch(/watch\(\s*connectionId,[\s\S]*?\{ immediate: true \}\s*\)/u)
  })

  test('on GitLab, lists the groups, and a chosen group covers its projects and subgroups', () => {
    expect(source).toContain('.listForgeGroups(workspaceId.value, connectionId.value)')
    expect(source).toContain('coveringGroup(repository.fullPath, chosenGroups)')
    expect(source).toContain('...(choice.value.groups.length === 0 ? undefined : { groups: [...choice.value.groups] })')
  })

  test('a select-all toggle loads every page, then chooses every group and unbound repository, or none', () => {
    expect(source).toContain('@update:model-value="toggleAll"')
    expect(source).toContain('while (nextPage.value !== undefined')
    expect(source).toContain(':model-value="allState"')
  })

  test('select all is unavailable until GitLab groups settle, and stops if the connection changes under it', () => {
    expect(source).toContain(':disabled="loading || groupsSettling ||')
    expect(source).toContain('if (requested !== connectionId.value) return')
  })

  test('shows loading, a retry after an error, an empty state, and what was bound', () => {
    expect(source).toContain('aria-label="Loading repositories"')
    expect(source).toContain("label: 'Try again'")
    expect(source).toContain('This connection reaches no repositories Kitman can bind.')
    expect(source).toContain('role="status"')
  })

  test('is the onboarding step, which stays to show what was bound, and the settings page', () => {
    expect(flow).toContain('<ChooseRepositories v-else @bound="stayAndRefresh" />')
    expect(flow).toContain('await navigateTo(stepPath(props.view.step), { replace: true })')
    expect(settings).toContain(
      '<ChooseRepositories v-if="workspaceAdmin" ref="chooseRepositories" :initial-connection-id='
    )
  })
})

import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import Profile from './Profile.vue'
import WorkspaceDangerZone from './WorkspaceDangerZone.vue'
import WorkspaceGeneral from './WorkspaceGeneral.vue'

type Sent = { readonly method: string; readonly path: string; readonly body: unknown }

/** Records each request and answers it with `reply`'s status and body, by default 200 with `workspace`. */
const fakeFetch = (reply: (path: string) => { status: number; body?: JsonValue } = () => ({ status: 200 })) => {
  const sent: Sent[] = []

  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init)
    const path = new URL(request.url).pathname
    const text = await request.text()
    const body: JsonValue | undefined = text.length > 0 ? JSON.parse(text) : undefined

    if (request.method !== 'GET') sent.push({ method: request.method, path, body })

    const answer = reply(path)

    return new Response(encodeJsonStringSync(answer.body ?? workspace), { status: answer.status })
  })

  return sent
}

afterEach(() => {
  vi.unstubAllGlobals()
})

const me = {
  actorType: 'human' as const,
  actorId: 'user-1',
  userId: 'user-1',
  credentialType: 'human_session' as const,
  displayName: 'Ada Lovelace',
  email: 'ada@example.test',
  avatarUrl: 'https://example.test/ada.png',
  timezone: 'Europe/London'
}

const workspace = {
  id: 'ws-1',
  name: 'Acme',
  slug: 'acme',
  plan: 'free' as const,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z'
}

const dangerProps = { workspaceId: 'ws-1', workspaceName: 'Acme', owner: true }

const generalProps = { workspace, workspaceId: 'ws-1', canChange: true, roleLabel: 'Owner', loadFailed: false }

const leaveRefusedWith = async (code: string) => {
  fakeFetch(() => ({ status: 400, body: { code, message: code } }))
  const wrapper = await mountSuspended(WorkspaceDangerZone, { props: dangerProps })
  const button = (label: string) => wrapper.findAll('button').find(found => found.text() === label)

  await button('Leave Workspace')?.trigger('click')
  await button('Leave, losing access')?.trigger('click')
  await flushPromises()

  return wrapper.get('[role="alert"]').text()
}

describe('Settings › Profile', () => {
  test('shows the avatar, display name, email and time zone, and saves only what changed', async () => {
    const sent = fakeFetch()
    const wrapper = await mountSuspended(Profile, { props: { me } })

    expect(wrapper.get('img').attributes('src')).toBe('https://example.test/ada.png')
    expect(wrapper.text()).toContain('Europe/London')

    const inputs = wrapper.findAll('input')
    const email = inputs.find(input => input.attributes('type') === 'email')
    const name = inputs.find(input => input.attributes('autocomplete') === 'name')

    expect(email?.element.value).toBe('ada@example.test')
    expect(email?.attributes('readonly')).toBeDefined()
    expect(email?.attributes('disabled')).toBeUndefined()
    await name?.setValue('Ada King')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(sent).toEqual([{ method: 'POST', path: '/v1/auth/update-user', body: { name: 'Ada King' } }])
  })

  test('refuses an avatar address that is no http or https address, and saves nothing', async () => {
    const sent = fakeFetch()
    const wrapper = await mountSuspended(Profile, { props: { me } })
    const avatar = wrapper.findAll('input').find(input => input.attributes('type') === 'url')

    await avatar?.setValue('ada.png')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(sent).toEqual([])
    expect(wrapper.text()).toContain('Enter an http or https address of an image, or leave it empty.')
  })

  test('keeps an unsaved edit when the profile is fetched again, and takes the new values when untouched', async () => {
    fakeFetch()
    const wrapper = await mountSuspended(Profile, { props: { me } })

    const input = (attribute: string, value: string) =>
      wrapper.findAll('input').find(found => found.attributes(attribute) === value)

    await input('autocomplete', 'name')?.setValue('Ada King')
    await wrapper.setProps({ me: { ...me, avatarUrl: 'https://example.test/new.png' } })

    expect(input('autocomplete', 'name')?.element.value).toBe('Ada King')

    await wrapper
      .findAll('button')
      .find(button => button.text() === 'Discard changes')
      ?.trigger('click')
    await wrapper.setProps({ me: { ...me, displayName: 'Ada Byron' } })

    expect(input('autocomplete', 'name')?.element.value).toBe('Ada Byron')
  })

  test('previews only an http or https avatar address', async () => {
    fakeFetch()
    const wrapper = await mountSuspended(Profile, { props: { me } })

    await wrapper
      .findAll('input')
      .find(input => input.attributes('type') === 'url')
      ?.setValue('https:')

    expect(wrapper.findAll('img').map(img => img.attributes('src'))).not.toContain('https:')
  })

  test('says why saving is unavailable before anything changed', async () => {
    fakeFetch()
    const wrapper = await mountSuspended(Profile, { props: { me } })
    const save = wrapper.findAll('button').find(button => button.text() === 'Save profile')

    expect(save?.attributes('disabled')).toBeDefined()
    expect(save?.attributes('title')).toBe('Change a field first')
  })

  test('keeps a refused save free of Workspace role wording', async () => {
    fakeFetch(path =>
      path.endsWith('/auth/update-user') ? { status: 403, body: { message: 'Forbidden' } } : { status: 200 }
    )
    const wrapper = await mountSuspended(Profile, { props: { me } })

    await wrapper
      .findAll('input')
      .find(input => input.attributes('autocomplete') === 'name')
      ?.setValue('Grace')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    const alert = wrapper.get('[role="alert"]').text()

    expect(alert).toContain('Your profile was not saved')
    expect(alert.toLowerCase()).not.toContain('workspace')
  })
})

describe('Settings › General', () => {
  test('saves a new name with the slug kept, and a logo', async () => {
    const sent = fakeFetch()

    const wrapper = await mountSuspended(WorkspaceGeneral, {
      props: { ...generalProps }
    })

    const inputs = wrapper.findAll('input')

    await inputs[0]?.setValue('Acme Labs')
    await inputs.find(input => input.attributes('type') === 'url')?.setValue('https://example.test/acme.png')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(sent).toEqual([
      {
        method: 'PATCH',
        path: '/v1/workspaces/ws-1',
        body: { name: 'Acme Labs', slug: 'acme', logo: 'https://example.test/acme.png' }
      }
    ])
  })

  test('says when another Workspace has the slug', async () => {
    fakeFetch(() => ({ status: 409 }))

    const wrapper = await mountSuspended(WorkspaceGeneral, {
      props: { ...generalProps }
    })

    await wrapper.findAll('input')[1]?.setValue('taken')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(wrapper.get('[role="alert"]').text()).toContain('Another Workspace has this slug. Choose another.')
  })

  test('keeps an unsaved edit when the Workspace is fetched again, and starts afresh in another Workspace', async () => {
    fakeFetch(() => ({ status: 500, body: {} }))
    const wrapper = await mountSuspended(WorkspaceGeneral, { props: { ...generalProps } })
    const name = () => wrapper.findAll('input')[0]

    await name()?.setValue('Acme Labs')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    await wrapper.setProps({ workspace: { ...workspace, releaseChannel: 'next' as const } })

    expect(name()?.element.value).toBe('Acme Labs')
    expect(wrapper.find('[role="alert"]').exists()).toBe(true)

    await wrapper.setProps({ workspaceId: 'ws-2', workspace: undefined })

    expect(name()?.element.value).toBe('')
    expect(name()?.attributes('disabled')).toBeDefined()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  test('discarding clears a failed save', async () => {
    fakeFetch(() => ({ status: 500, body: {} }))
    const wrapper = await mountSuspended(WorkspaceGeneral, { props: { ...generalProps } })

    await wrapper.findAll('input')[0]?.setValue('Acme Labs')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    await wrapper
      .findAll('button')
      .find(button => button.text() === 'Discard changes')
      ?.trigger('click')

    expect(wrapper.findAll('input')[0]?.element.value).toBe('Acme')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  test('says when the Workspace did not load, and offers to retry', async () => {
    fakeFetch()

    const wrapper = await mountSuspended(WorkspaceGeneral, {
      props: { ...generalProps, workspace: undefined, loadFailed: true }
    })

    expect(wrapper.text()).toContain('The Workspace did not load')

    await wrapper
      .findAll('button')
      .find(button => button.text() === 'Retry')
      ?.trigger('click')

    expect(wrapper.emitted('retry')).toHaveLength(1)
  })

  test('keeps a loaded Workspace editable without the load alert when a refetch fails', async () => {
    fakeFetch()

    const wrapper = await mountSuspended(WorkspaceGeneral, { props: { ...generalProps, loadFailed: true } })

    expect(wrapper.text()).not.toContain('The Workspace did not load')
    expect(wrapper.findAll('input')[0]?.attributes('disabled')).toBeUndefined()
  })

  test('deletes the Workspace only once its owner types its name', async () => {
    const sent = fakeFetch(() => ({ status: 200, body: { deleted: true, lifecycleCaseId: 'case-1' } }))
    const wrapper = await mountSuspended(WorkspaceDangerZone, { props: dangerProps })
    const button = (label: string) => wrapper.findAll('button').find(found => found.text() === label)

    await button('Delete Workspace')?.trigger('click')

    expect(button('Delete forever')?.attributes('disabled')).toBeDefined()

    await wrapper.find('input').setValue('acme')

    expect(button('Delete forever')?.attributes('disabled')).toBeDefined()

    await wrapper.find('input').setValue('Acme')
    await button('Delete forever')?.trigger('click')
    await flushPromises()

    expect(sent).toEqual([{ method: 'DELETE', path: '/v1/workspaces/ws-1', body: { confirmation: 'Acme' } }])
  })

  test('keeps Delete disabled for anyone but an owner, with its reason', async () => {
    const wrapper = await mountSuspended(WorkspaceDangerZone, { props: { ...dangerProps, owner: false } })
    const remove = wrapper.findAll('button').find(found => found.text() === 'Delete Workspace')

    expect(remove?.attributes('disabled')).toBeDefined()
    expect(remove?.attributes('title')).toBe('Only a Workspace owner can delete it')
  })

  test('says a legal hold keeps the Workspace', async () => {
    fakeFetch(() => ({ status: 409, body: { error: { code: 'conflict', message: 'held' } } }))
    const wrapper = await mountSuspended(WorkspaceDangerZone, { props: dangerProps })
    const button = (label: string) => wrapper.findAll('button').find(found => found.text() === label)

    await button('Delete Workspace')?.trigger('click')
    await wrapper.find('input').setValue('Acme')
    await button('Delete forever')?.trigger('click')
    await flushPromises()

    expect(wrapper.find('[role="alert"]').text()).toContain('A legal hold keeps its data. Release the hold first.')
  })

  test('says why a delete was refused, and treats a Workspace already gone as deleted', async () => {
    const refusedWith = async (status: number) => {
      fakeFetch(() => ({ status, body: { error: { code: 'refused', message: 'refused' } } }))
      const wrapper = await mountSuspended(WorkspaceDangerZone, { props: dangerProps })
      const button = (label: string) => wrapper.findAll('button').find(found => found.text() === label)

      await button('Delete Workspace')?.trigger('click')
      await wrapper.find('input').setValue('Acme')
      await button('Delete forever')?.trigger('click')
      await flushPromises()

      const alert = wrapper.find('[role="alert"]')

      return alert.exists() ? alert.text() : undefined
    }

    expect(await refusedWith(400)).toContain('The name you typed no longer matches the Workspace.')
    expect(await refusedWith(500)).toContain('The Workspace was not deleted. Try again.')
    expect(await refusedWith(404)).toBeUndefined()
  })

  test('leaves the Workspace once confirmed', async () => {
    const sent = fakeFetch()
    const wrapper = await mountSuspended(WorkspaceDangerZone, { props: dangerProps })
    const button = (label: string) => wrapper.findAll('button').find(found => found.text() === label)

    await button('Leave Workspace')?.trigger('click')
    await button('Leave, losing access')?.trigger('click')
    await flushPromises()

    expect(sent).toEqual([{ method: 'POST', path: '/v1/auth/organization/leave', body: { organizationId: 'ws-1' } }])
  })

  test('says an only owner cannot leave, and only when Better Auth says so', async () => {
    expect(await leaveRefusedWith('YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER')).toContain(
      'You are its only owner. Make someone else an owner first.'
    )
    expect(await leaveRefusedWith('ORGANIZATION_NOT_FOUND')).toContain('You did not leave the Workspace. Try again.')
  })

  test('treats a retried leave that finds no membership as left', async () => {
    fakeFetch(() => ({ status: 400, body: { code: 'MEMBER_NOT_FOUND', message: 'Member not found' } }))
    const wrapper = await mountSuspended(WorkspaceDangerZone, { props: dangerProps })
    const button = (label: string) => wrapper.findAll('button').find(found => found.text() === label)

    await button('Leave Workspace')?.trigger('click')
    await button('Leave, losing access')?.trigger('click')
    await flushPromises()

    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })
})

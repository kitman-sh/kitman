import type { RunFileSearchMatch, RunFileSearchResult } from '@kitman/core/browser'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { afterEach, describe, expect, test, vi } from 'vitest'
import RunFileSearch from './RunFileSearch.vue'

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('RunFileSearch', () => {
  test('searches across Runs with regex and filters, shows file/line/link, and loads more pages', async () => {
    const calls: string[] = []

    const firstHit: RunFileSearchMatch = {
      file: {
        id: 'file-1',
        runId: 'run-1',
        name: 'platform-quality.log',
        step: 'verify:1',
        madeBy: 'check',
        contentType: 'text/x-log',
        byteSize: 2048,
        encoding: 'zstd',
        contentBytes: 40_960,
        createdAt: '2026-12-18T10:00:00.000Z'
      },
      run: {
        id: 'run-1',
        loopId: 'software-engineering:build',
        status: 'completed',
        taskId: 'task-1',
        taskKey: 'KIT-1004'
      },
      check: { name: 'platform:quality', status: 'failed', evidenceId: 'ev-1' },
      lineNumber: 42,
      byteOffset: 1024,
      line: 'FAIL src/foo.test.ts > timed out',
      link: '/runs/run-1?tab=files&file=file-1&line=42&offset=1024'
    }

    const firstPage: RunFileSearchResult = {
      matches: [firstHit],
      filesScanned: 3,
      hasMore: true,
      nextCursor: 'cursor-1'
    }

    const secondPage: RunFileSearchResult = {
      matches: [
        {
          ...firstHit,
          file: { ...firstHit.file, id: 'file-2', runId: 'run-2', name: 'test.log', verificationAttempt: 2 },
          run: { ...firstHit.run, id: 'run-2' },
          lineNumber: 9,
          byteOffset: 120,
          line: 'FAIL src/bar.test.ts > timed out',
          link: '/runs/run-2?tab=files&file=file-2&line=9&offset=120'
        }
      ],
      filesScanned: 1,
      hasMore: false
    }

    vi.stubGlobal(
      'fetch',
      vi.fn<(input: string | URL | Request) => Promise<Response>>(async input => {
        const url = RuntimeType.isString(input) ? input : input instanceof URL ? input.toString() : input.url
        calls.push(url)

        return Response.json(calls.length === 1 ? firstPage : secondPage)
      })
    )

    const wrapper = await mountSuspended(RunFileSearch, {
      props: { workspaceId: 'ws-1' },
      attachTo: document.body
    })

    await wrapper.find('#run-file-search-query').setValue('timed out')

    const regexButton = wrapper.findAll('button').find(button => button.text().trim() === 'Regex')

    await regexButton?.trigger('click')
    await wrapper.find('input[placeholder="e.g. KIT-1004"]').setValue('KIT-1004')
    await wrapper.find('input[placeholder="e.g. platform:quality"]').setValue('platform:quality')
    await wrapper.find('form').trigger('submit')

    await vi.waitFor(() => expect(wrapper.text()).toContain('platform-quality.log:42'))
    expect(wrapper.text()).toContain('FAIL src/foo.test.ts > timed out')
    expect(wrapper.text()).toContain('KIT-1004')
    expect(wrapper.text()).toContain('platform:quality (failed)')
    expect(wrapper.find('a[href="/runs/run-1?tab=files&file=file-1&line=42&offset=1024"]').exists()).toBe(true)

    expect(calls[0]).toContain('/v1/workspaces/ws-1/run-files/search?')
    expect(calls[0]).toContain('q=timed+out')
    expect(calls[0]).toContain('mode=regex')
    expect(calls[0]).toContain('task=KIT-1004')
    expect(calls[0]).toContain('check=platform%3Aquality')
    expect(calls[0]).not.toContain('limit=')

    const loadMore = wrapper.findAll('button').find(button => button.text().includes('Load more matches'))

    await loadMore?.trigger('click')
    await vi.waitFor(() => expect(wrapper.text()).toContain('test.log:9'))
    expect(wrapper.text()).toContain('try 2')
    expect(wrapper.text()).not.toContain('try 1')
    expect(calls[1]).toContain('cursor=cursor-1')
  })
})

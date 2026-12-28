import { useAtomValue } from '@effect/atom-vue'
import type { RunFileList, RunFileText, RunFileUrls, RunFileView } from '@kitman/core'
import { browserFetchJson } from '~/utils/browser-request'
import { queryReadView, readValue, readView } from '~/utils/kitman-atoms'
import { runFileLinks } from '~/utils/run-file-links'
import { fileAnnouncements, isRunFileChange } from '~/utils/run-files'
import { workspaceStorageAtom } from '~/utils/settings-atoms'

function useFilesUrl() {
  const config = useRuntimeConfig()

  return (runId: string, path = '') =>
    `${config.public.kitmanApiBaseUrl}/v1/runs/${encodeURIComponent(runId)}/files${path}`
}

export const runFilesKey = (runId: string, step?: string) => ['kitman', 'run', runId, 'files', step ?? null]

/** A Run's files, or one Step's: the list, or only its count without access to the Run's repositories. */
export function useRunFileList(runId: () => string, step: () => string | undefined = () => undefined) {
  const filesUrl = useFilesUrl()

  return useQuery<RunFileList>({
    queryKey: computed(() => runFilesKey(runId(), step())),
    enabled: useHydratedQueryEnabled(() => runId().length > 0),
    queryFn: ({ signal }) => {
      const only = step()

      return browserFetchJson<RunFileList>(
        'listRunFiles',
        filesUrl(runId(), only === undefined ? '' : `?${new URLSearchParams({ step: only })}`),
        { credentials: 'include', signal }
      )
    }
  })
}

/** Everything a page that shows a Run's files needs: the list kept live, links, the Workspace's limits and removal. */
export function useRunFiles(input: {
  readonly runId: () => string
  readonly workspaceId: () => string
  readonly teamId: () => string | undefined
  readonly step?: () => string | undefined
}) {
  const filesUrl = useFilesUrl()

  const refetchInTurn = useRefetchInTurn()

  const list = useRunFileList(input.runId, input.step)

  const view = computed(() =>
    queryReadView({ data: list.data.value, error: list.error.value, isFetching: list.isFetching.value })
  )

  useRunScopeLive({
    workspaceId: computed(input.workspaceId),
    teamId: computed(input.teamId),
    changed: event => isRunFileChange(event, input.runId()),
    refresh: () => void refetchInTurn({ queryKey: runFilesKey(input.runId(), input.step?.()) })
  })

  const links = computed(() => {
    const runId = input.runId()

    return runFileLinks(
      async (ids, use) =>
        (
          await browserFetchJson<RunFileUrls>('createRunFileUrls', filesUrl(runId, '/urls'), {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ids, use })
          })
        ).urls,
      Date.now,
      (id, { offset, length }) =>
        browserFetchJson<RunFileText>(
          'readRunFile',
          filesUrl(
            runId,
            `/${encodeURIComponent(id)}/text?${new URLSearchParams({ offset: String(offset), length: String(length) })}`
          ),
          { credentials: 'include' }
        ),
      id => filesUrl(runId, `/${encodeURIComponent(id)}/content`)
    )
  })

  const storageResult = useAtomValue(() => workspaceStorageAtom(input.workspaceId()))

  const storage = computed(() => readValue(readView(storageResult.value)))

  const said = ref('')

  watch(
    () => list.data.value,
    (next, previous) => {
      if (next === undefined || previous === undefined || !('files' in next) || !('files' in previous)) return

      const changes = fileAnnouncements(previous.files, next.files)

      if (changes.length) said.value = changes.join(' ')
    }
  )

  const queryClient = useQueryClient()

  async function remove(file: RunFileView, note: string | undefined) {
    await browserFetchJson<RunFileView>('removeRunFile', filesUrl(input.runId(), `/${encodeURIComponent(file.id)}`), {
      method: 'DELETE',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(note === undefined ? {} : { note })
    })
    said.value = `Removed ${file.name}. The Run notes that you removed it.`
    await queryClient.invalidateQueries({ queryKey: ['kitman', 'run', input.runId(), 'files'] })
  }

  return { list, view, links, storage, said, remove }
}

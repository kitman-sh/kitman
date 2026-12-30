import { digestSha256 } from '@kitman/core/crypto'
import { currentDate, toDate, wallClockDate, wallClockMillis } from '@kitman/core/time'
import {
  ContextPackModes,
  LiveEventTypes,
  type ContextPackResult,
  type Decision,
  type LiveEvent,
  type Memory,
  type Proposal,
  type RepoBinding,
  type Session,
  type SessionUpdate,
  type Task,
  type TaskAsset,
  type TaskAssetCreate,
  type TaskDependencyView,
  type TaskExecutionRecord,
  type TaskLink,
  type TaskLinkCreate,
  type TaskThreadEntry,
  type TaskThreadEntryCreate,
  type Workspace
} from '@kitman/core'
import { listBuiltInLaunchProfiles, loadAgentRuntimeConfig, setDefaultAgentRuntimeProfile } from '@kitman/agent-runtime'
import { useKeyboard, usePaste, useRenderer } from '@opentui/solid'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Cause from 'effect/Cause'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Schedule from 'effect/Schedule'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { For, Match, Switch, createSignal, onCleanup, onMount } from 'solid-js'
import { agentCredentialForApi, readAuthStore, sessionForApi, storeSession, type StoredSession } from '../auth'
import { createSdkClient, refreshSession, shouldRefresh } from '../client'
import { putPresignedAsset } from '../assets'
import {
  DefaultApiUrl,
  loadConfig,
  readUserConfig,
  writeUserConfig,
  type CliConfig,
  type resolveConfig
} from '../config'
import { CliError } from '../errors'
import { keepSignIn } from '../joined-machine'
import { setupMcpAgentCredential } from '../mcp-auth'
import { browserLogin, openBrowser, toStoredSession } from '../oauth'
import { repoBindingInputFromCurrentRepo } from '../repo-binding-setup'
import { openQuestionIds } from './components/thread-timeline'
import { commandAvailable } from './launch-profile'
import type { TuiLiveAdapter, TuiLiveConnectInput, TuiLiveConnectionState, TuiLiveSnapshot } from './live-adapter'
import { createDefaultTuiLiveAdapter } from './live-transport'
import { TasksScreen, type WorkPanel } from './screens/tasks'
import { createTuiClient, type KitmanTuiClient } from './tui-client'

/** Starts TUI work from a UI callback without waiting for it. */
function fork<A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) {
  return Effect.runFork(effect.pipe(Effect.provide(BunServices.layer)))
}

type TuiTeamSnapshot = {
  readonly apiUrl: string
  readonly workspaceId?: string
  readonly teamId: string
  readonly tasks: readonly Task[]
}

export type TuiStartupSnapshot = {
  readonly apiUrl: string
  readonly apiUrlSource: string
  readonly api?: 'reachable' | 'unreachable' | 'not_checked'
  readonly diagnostic?: string
  readonly account: 'signed_in' | 'missing'
  readonly workspace: 'selected' | 'missing'
  readonly team: 'selected' | 'missing'
  readonly mcp?: 'configured' | 'missing' | 'skipped'
  readonly workspaceId?: string
  readonly teamId?: string
  readonly defaultWorkspaceName?: string
  readonly defaultTeamName?: string
  readonly workspaces?: readonly TuiWorkspaceChoice[]
  readonly teams?: readonly TuiTeamChoice[]
  readonly mcpProfiles?: readonly TuiMcpProfile[]
}

type TuiWorkspaceChoice = Pick<Workspace, 'id' | 'name'>

type TuiTeamChoice = { readonly id: string; readonly name: string }

type TuiMcpProfile = {
  readonly id: string
  readonly name: string
  readonly verified: boolean
}

type TuiTaskDetails = {
  readonly task: Task
  readonly threadEntries: readonly TaskThreadEntry[]
  readonly links: readonly TaskLink[]
  readonly assets: readonly TaskAsset[]
  readonly dependencies?: readonly TaskDependencyView[]
  readonly sessions?: readonly Session[]
  readonly sessionUpdates?: readonly SessionUpdate[]
  readonly executionRecord?: TaskExecutionRecord
  readonly contextPacks?: readonly ContextPackResult[]
  readonly memories?: readonly Memory[]
  readonly proposals?: readonly Proposal[]
  readonly decisions?: readonly Decision[]
  readonly repoBindings?: readonly RepoBinding[]
  readonly repoBindingsError?: string
}

type TuiAgentProfileChoice = {
  readonly id: string
  readonly name: string
  readonly command: string
  readonly configured: boolean
  readonly installed: boolean
}

type TuiAgentsSnapshot = {
  readonly defaultProfileId: string
  readonly localProfiles: readonly TuiAgentProfileChoice[]
  readonly remoteAgents: readonly []
}

/** Runtime work the TUI starts from UI events; the platform services are provided where it runs. */
export type TuiEffect<A> = Effect.Effect<A, Error, BunServices.BunServices>

export type KitmanTuiRuntime = {
  readonly loadStartup?: () => TuiEffect<TuiStartupSnapshot>
  readonly startBrowserLogin?: () => TuiEffect<void>
  readonly createWorkspace?: (name: string) => TuiEffect<void>
  readonly selectWorkspace?: (workspace: TuiWorkspaceChoice) => TuiEffect<void>
  readonly createTeam?: (name: string) => TuiEffect<void>
  readonly selectTeam?: (team: TuiTeamChoice) => TuiEffect<void>
  readonly setupMcp?: (profile: TuiMcpProfile) => TuiEffect<void>
  readonly skipMcp?: () => TuiEffect<void>
  readonly createRepoBindingFromCurrentRepo?: () => TuiEffect<RepoBinding>
  readonly loadTeam: () => TuiEffect<TuiTeamSnapshot>
  readonly loadDetails: (taskId: string) => TuiEffect<TuiTaskDetails>
  readonly answerQuestion: (taskId: string, questionEntryId: string, content: string) => TuiEffect<void>
  readonly createTaskLink?: (taskId: string, input: TaskLinkCreate) => TuiEffect<TaskLink>
  readonly createTaskThreadEntry?: (taskId: string, input: TaskThreadEntryCreate) => TuiEffect<TaskThreadEntry>
  readonly uploadAssetFromPath?: (taskId: string, path: string) => TuiEffect<void>
  readonly loadAgents?: () => TuiEffect<TuiAgentsSnapshot>
  readonly configureLocalAgent?: (profileId: string) => TuiEffect<void>
  readonly connectLive?: (input: TuiLiveConnectInput) => TuiEffect<TuiLiveAdapter>
}

type KitmanTuiAppProps = {
  readonly runtime?: KitmanTuiRuntime
  readonly onQuit?: () => void
}

type TuiPhase = 'loading' | 'ready' | 'onboarding' | 'error'

type ReadyOverlay =
  | 'none'
  | 'help'
  | 'actions'
  | 'upload'
  | 'linkPaste'
  | 'threadPaste'
  | 'pastePreview'
  | 'boardFilter'
  | 'fullDetail'
  | 'switchContext'

type ReadyTab = 'work' | 'agents'

type OnboardingStep = 'auth' | 'workspace' | 'team' | 'mcp' | 'complete'

type OnboardingTone = 'complete' | 'active' | 'pending'

type ContextSwitchMode = 'workspace' | 'team'

type ResolvedRuntime = {
  readonly apiUrl: string
  readonly workspaceId: string
  readonly teamId: string
  readonly accessToken: string
  readonly client: KitmanTuiClient
}

type ResolvedSessionRuntime = {
  readonly apiUrl: string
  readonly session: StoredSession
  readonly config: ReturnType<typeof resolveConfig>
  readonly client: Effect.Success<ReturnType<typeof createSdkClient>>
}

type ShortcutSection = {
  readonly title: string
  readonly rows: readonly string[]
}

type DetailLine = {
  readonly text: string
  readonly fg?: string
}

type PastePreview = {
  readonly kind: 'asset' | 'multiAsset' | 'link' | 'text'
  readonly rawText: string
  readonly paths: readonly string[]
}

const WorkPanels: readonly WorkPanel[] = ['tasks', 'detail', 'thread', 'answer', 'links', 'assets']

const ClientId = 'kitman-cli'

const OnboardingPalette = {
  accent: '#22C55E',
  active: '#38BDF8',
  foreground: '#F8FAFC',
  muted: '#94A3B8',
  panel: '#111827',
  selectedForeground: '#0F172A',
  surface: '#0F172A'
} as const

export function KitmanTuiApp(props: KitmanTuiAppProps) {
  const renderer = useRenderer()
  renderer.setMaxListeners(100)
  const runtime = props.runtime ?? createDefaultTuiRuntime()
  const [phase, setPhase] = createSignal<TuiPhase>('loading')
  const [message, setMessage] = createSignal('Loading Kitman TUI...')
  const [apiUrl, setApiUrl] = createSignal(DefaultApiUrl)
  const [workspaceId, setWorkspaceId] = createSignal('')
  const [teamId, setTeamId] = createSignal('')
  const [startup, setStartup] = createSignal<TuiStartupSnapshot>()
  const [onboardingIndex, setOnboardingIndex] = createSignal(0)
  const [tasks, setTasks] = createSignal<readonly Task[]>([])
  const [selectedIndex, setSelectedIndex] = createSignal(0)
  const [selectedTaskId, setSelectedTaskId] = createSignal<string | undefined>()
  const [details, setDetails] = createSignal<TuiTaskDetails>()
  const [answerDraft, setAnswerDraft] = createSignal('')
  const [answerEditing, setAnswerEditing] = createSignal(false)
  const [readyOverlay, setReadyOverlay] = createSignal<ReadyOverlay>('none')
  const [readyTab, setReadyTab] = createSignal<ReadyTab>('work')
  const [contextSwitchMode, setContextSwitchMode] = createSignal<ContextSwitchMode>('workspace')
  const [contextSwitchIndex, setContextSwitchIndex] = createSignal(0)
  const [focusedWorkPanel, setFocusedWorkPanel] = createSignal<WorkPanel>('tasks')
  const [workScrollOffsets, setWorkScrollOffsets] = createSignal<Partial<Record<WorkPanel, number>>>({})
  const [uploadPathDraft, setUploadPathDraft] = createSignal('')
  const [linkUrlDraft, setLinkUrlDraft] = createSignal('')
  const [threadPasteDraft, setThreadPasteDraft] = createSignal('')
  const [pastePreview, setPastePreview] = createSignal<PastePreview>()
  const [boardFilterDraft, setBoardFilterDraft] = createSignal('')
  const [boardFilter, setBoardFilter] = createSignal('')
  const [agents, setAgents] = createSignal<TuiAgentsSnapshot>()
  const [selectedAgentProfileIndex, setSelectedAgentProfileIndex] = createSignal(0)
  const [events, setEvents] = createSignal<readonly string[]>([])
  const [liveState, setLiveState] = createSignal<TuiLiveConnectionState>('disconnected')
  const [liveLastSyncAt, setLiveLastSyncAt] = createSignal<string | undefined>()
  const [liveNowMs, setLiveNowMs] = createSignal(wallClockMillis())
  let detailsRequestId = 0
  let liveAdapter: TuiLiveAdapter | undefined
  let liveAdapterScopeKey = ''
  let liveAdapterGeneration = 0
  let liveSyncRequestId = 0

  const boardTasks = () => filterBoardTasks(tasks(), boardFilter())

  const selectedTask = () => {
    const items = boardTasks()
    const loaded = details()?.task
    const selected = items.find(task => task.id === selectedTaskId()) ?? items[selectedIndex()]

    return selected && loaded?.id === selected.id ? loaded : selected
  }

  const hasOpenQuestion = () => openQuestionIds(details()?.threadEntries ?? []).length > 0

  const liveClock = Effect.sync(() => setLiveNowMs(wallClockMillis())).pipe(Effect.repeat(Schedule.spaced('1 second')))

  let liveClockFiber: Fiber.Fiber<unknown, unknown> | undefined

  onMount(() => {
    fork(loadInitialState())
    liveClockFiber = fork(liveClock)
  })

  onCleanup(() => {
    fork(disposeLiveAdapter())

    if (liveClockFiber !== undefined) fork(Fiber.interrupt(liveClockFiber))
  })

  usePaste(event => {
    if (phase() !== 'ready' || readyTab() !== 'work' || selectedTask() === undefined) return

    if (readyOverlay() !== 'none' && readyOverlay() !== 'fullDetail') return

    const text = new TextDecoder().decode(event.bytes).trim()

    if (text.length === 0) return

    setPastePreview(classifyPaste(text))
    setReadyOverlay('pastePreview')
    setMessage('Paste preview')
  })

  useKeyboard(key => {
    const name = (key.name || key.sequence || '').toLocaleLowerCase()

    if (phase() === 'ready' && answerEditing()) {
      if (key.ctrl && name === 'c') {
        key.preventDefault()
        requestQuit()

        return
      }

      if (name === 'escape') {
        key.preventDefault()
        setAnswerEditing(false)

        return
      }

      return
    }

    if (phase() === 'ready' && readyOverlay() === 'pastePreview') {
      if (key.ctrl && name === 'c') {
        key.preventDefault()
        requestQuit()

        return
      }

      if (name === 'escape') {
        key.preventDefault()
        setPastePreview(undefined)
        setReadyOverlay('none')
        setMessage('Paste cancelled')

        return
      }

      if (name === 'enter' || name === 'return') {
        key.preventDefault()
        fork(confirmPastePreview())

        return
      }

      return
    }

    if (phase() === 'ready' && readyOverlay() === 'upload') {
      if (key.ctrl && name === 'c') {
        key.preventDefault()
        requestQuit()

        return
      }

      if (name === 'escape') {
        key.preventDefault()
        setMessage('Task actions')
        setReadyOverlay('actions')

        return
      }

      if (name === 'enter' || name === 'return') {
        key.preventDefault()
        fork(uploadSelectedAssetFromPath())

        return
      }

      return
    }

    if (phase() === 'ready' && readyOverlay() === 'linkPaste') {
      if (key.ctrl && name === 'c') {
        key.preventDefault()
        requestQuit()

        return
      }

      if (name === 'escape') {
        key.preventDefault()
        setLinkUrlDraft('')
        setReadyOverlay('actions')
        setMessage('Task actions')

        return
      }

      if (name === 'enter' || name === 'return') {
        key.preventDefault()
        fork(createSelectedTaskLinkFromDraft())

        return
      }

      return
    }

    if (phase() === 'ready' && readyOverlay() === 'threadPaste') {
      if (key.ctrl && name === 'c') {
        key.preventDefault()
        requestQuit()

        return
      }

      if (name === 'escape') {
        key.preventDefault()
        setThreadPasteDraft('')
        setReadyOverlay('actions')
        setMessage('Task actions')

        return
      }

      if (name === 'enter' || name === 'return') {
        key.preventDefault()
        fork(createSelectedTaskThreadEntryFromDraft())

        return
      }

      return
    }

    if (phase() === 'ready' && readyOverlay() === 'boardFilter') {
      if (key.ctrl && name === 'c') {
        key.preventDefault()
        requestQuit()

        return
      }

      if (name === 'escape') {
        key.preventDefault()
        setBoardFilterDraft(boardFilter())
        setReadyOverlay('none')
        setMessage('Ready')

        return
      }

      if (name === 'enter' || name === 'return') {
        key.preventDefault()
        fork(applyBoardFilterFromDraft())

        return
      }

      return
    }

    if (phase() === 'ready' && readyOverlay() === 'fullDetail') {
      if (key.ctrl && name === 'c') {
        key.preventDefault()
        requestQuit()

        return
      }

      if (name === 'escape') {
        key.preventDefault()
        setReadyOverlay('none')
        setMessage('Returned to Tasks')

        return
      }

      return
    }

    if (name === 'q' || key.raw === 'Q' || (key.ctrl && name === 'c')) {
      key.preventDefault()
      requestQuit()

      return
    }

    if (phase() === 'onboarding') {
      if (name === 'enter' || name === 'return') {
        key.preventDefault()
        fork(runOnboardingPrimaryAction())

        return
      }

      if (name === 'j' || name === 'down') {
        key.preventDefault()
        moveOnboardingSelection(1)

        return
      }

      if (name === 'k' || name === 'up') {
        key.preventDefault()
        moveOnboardingSelection(-1)

        return
      }

      return
    }

    if (phase() !== 'ready') return

    if (readyOverlay() === 'none') {
      if (name === 'w') {
        key.preventDefault()
        setReadyTab('work')
        setMessage('Ready')

        return
      }

      if (name === 'g') {
        key.preventDefault()
        setReadyTab('agents')
        setMessage('Agents')
        fork(loadAgentsState())

        return
      }

      if (readyTab() === 'work' && name === 'tab') {
        key.preventDefault()
        focusWorkPanel(key.shift ? -1 : 1)

        return
      }

      if (readyTab() === 'work' && (name === 'pageup' || name === 'pagedown' || name === 'home' || name === 'end')) {
        key.preventDefault()
        scrollWorkPanel(name)

        return
      }

      if (name === 'o') {
        key.preventDefault()
        fork(openContextSwitcher())

        return
      }

      if (readyTab() === 'work' && name === '/') {
        key.preventDefault()
        openBoardFilter()

        return
      }

      if (readyTab() === 'work' && name === 'escape' && boardFilter().length > 0) {
        key.preventDefault()
        fork(clearBoardFilter())

        return
      }
    }

    if (readyOverlay() === 'switchContext') {
      if (name === 'escape') {
        key.preventDefault()
        setReadyOverlay('none')
        setMessage('Ready')

        return
      }

      if (name === 'tab') {
        key.preventDefault()
        toggleContextSwitchMode()

        return
      }

      if (name === 'w') {
        key.preventDefault()
        setContextSwitchMode('workspace')
        setContextSwitchIndex(0)

        return
      }

      if (name === 'p') {
        key.preventDefault()
        setContextSwitchMode('team')
        setContextSwitchIndex(0)

        return
      }

      if (name === 'r') {
        key.preventDefault()
        fork(refreshContextSwitcher())

        return
      }

      if (name === 'j' || name === 'down') {
        key.preventDefault()
        moveContextSwitchSelection(1)

        return
      }

      if (name === 'k' || name === 'up') {
        key.preventDefault()
        moveContextSwitchSelection(-1)

        return
      }

      if (name === 'enter' || name === 'return') {
        key.preventDefault()
        fork(selectContextSwitchChoice())

        return
      }

      return
    }

    if (readyOverlay() === 'help' || readyOverlay() === 'actions') {
      if (name === 'escape') {
        key.preventDefault()
        setMessage('Ready')
        setReadyOverlay('none')

        return
      }

      if (readyOverlay() === 'actions' && name === 'u') {
        key.preventDefault()
        setMessage('Paste local asset path')
        setUploadPathDraft('')
        setReadyOverlay('upload')

        return
      }

      if (readyOverlay() === 'actions' && name === 'l') {
        key.preventDefault()
        setMessage('Paste Task link URL')
        setLinkUrlDraft('')
        setReadyOverlay('linkPaste')

        return
      }

      if (readyOverlay() === 'actions' && name === 't') {
        key.preventDefault()
        setMessage('Paste Task thread note')
        setThreadPasteDraft('')
        setReadyOverlay('threadPaste')

        return
      }

      if (readyOverlay() === 'actions' && name === 'b') {
        key.preventDefault()
        fork(createRepoBindingForCurrentRepo())

        return
      }

      return
    }

    if (name === '?' || key.raw === '?') {
      key.preventDefault()
      setMessage('Shortcut overview')
      setReadyOverlay('help')

      return
    }

    if (name === 'x' && selectedTask()) {
      key.preventDefault()
      setMessage('Task actions')
      setReadyOverlay('actions')

      return
    }

    if ((name === 'enter' || name === 'return') && readyTab() === 'work' && selectedTask()) {
      key.preventDefault()
      setMessage('Full Task Detail')
      setReadyOverlay('fullDetail')

      return
    }

    if (readyTab() === 'agents') {
      if (/^[1-9]$/.test(name)) {
        const profile = agents()?.localProfiles[Number(name) - 1]

        if (profile) {
          key.preventDefault()
          fork(configureLocalAgentProfile(profile.id))

          return
        }
      }

      if (name === 'j' || name === 'down') {
        key.preventDefault()
        moveAgentProfileSelection(1)

        return
      }

      if (name === 'k' || name === 'up') {
        key.preventDefault()
        moveAgentProfileSelection(-1)

        return
      }

      if (name === 'enter' || name === 'return') {
        const profile = agents()?.localProfiles[selectedAgentProfileIndex()]

        if (profile) {
          key.preventDefault()
          fork(configureLocalAgentProfile(profile.id))

          return
        }
      }

      if (name === 'r') {
        key.preventDefault()
        fork(loadAgentsState())

        return
      }

      return
    }

    if (name === 'a' && hasOpenQuestion()) {
      key.preventDefault()
      setReadyOverlay('none')
      setAnswerEditing(true)

      return
    }

    if (name === 'r') {
      key.preventDefault()
      fork(loadTeam())

      return
    }

    if (focusedWorkPanel() !== 'tasks') {
      if (name === 'j' || name === 'down') {
        key.preventDefault()
        scrollWorkPanel('pagedown', 1)
      }

      if (name === 'k' || name === 'up') {
        key.preventDefault()
        scrollWorkPanel('pageup', 1)
      }

      return
    }

    if (name === 'j' || name === 'down') {
      key.preventDefault()
      fork(selectTask(selectedIndex() + 1))

      return
    }

    if (name === 'k' || name === 'up') {
      key.preventDefault()
      fork(selectTask(selectedIndex() - 1))
    }
  })

  function createRepoBindingForCurrentRepo() {
    return Effect.asVoid(
      Effect.gen(function* () {
        const binding = yield* requiredRuntimeAction(
          runtime.createRepoBindingFromCurrentRepo,
          'RepoBinding setup is unavailable.'
        )()

        setReadyOverlay('none')
        announce(`RepoBinding added: ${binding.provider}:${binding.owner}/${binding.name}`)
        const task = selectedTask()

        if (task) yield* loadDetails(task.id)
      }).pipe(
        Effect.catchCause(cause =>
          Effect.sync(() => {
            const error = Cause.squash(cause)

            announce(`RepoBinding setup failed: ${errorMessage(error)}`)
          })
        )
      )
    )
  }

  function announce(nextMessage: string) {
    setMessage(nextMessage)
    setEvents(current => [...current, nextMessage].slice(-4))
  }

  function requestQuit() {
    if (props.onQuit) props.onQuit()
    else renderer.destroy()
  }

  function loadInitialState() {
    return Effect.gen(function* () {
      setPhase('loading')
      setMessage('Checking Kitman setup...')

      return yield* Effect.gen(function* () {
        const snapshot = runtime.loadStartup ? yield* runtime.loadStartup() : undefined

        if (snapshot && isStartupComplete(snapshot) && startup()) {
          setStartup(snapshot)
          setApiUrl(snapshot.apiUrl)
          setWorkspaceId(snapshot.workspaceId ?? '')
          setTeamId(snapshot.teamId ?? '')
          setDetails(undefined)
          setTasks([])
          setOnboardingIndex(0)
          setPhase('onboarding')
          setMessage('Setup complete')

          return
        }

        if (snapshot && !isStartupComplete(snapshot)) {
          const previousStartup = startup()
          const previousStep = previousStartup ? onboardingStep(previousStartup) : undefined
          const nextStep = onboardingStep(snapshot)
          setStartup(snapshot)
          setApiUrl(snapshot.apiUrl)
          setWorkspaceId(snapshot.workspaceId ?? '')
          setTeamId('')
          setDetails(undefined)
          setTasks([])

          if (previousStep !== nextStep) setOnboardingIndex(0)
          setPhase('onboarding')
          setMessage('Setup required')

          return
        }

        yield* loadTeam()
      }).pipe(
        Effect.catchCause(cause =>
          Effect.sync(() => {
            const error = Cause.squash(cause)

            setPhase('error')
            setMessage(errorMessage(error))
          })
        )
      )
    })
  }

  function moveOnboardingSelection(delta: number) {
    const count = onboardingChoiceCount(startup())

    if (count <= 1) return

    const next = Math.max(0, Math.min(onboardingIndex() + delta, count - 1))
    setOnboardingIndex(next)
  }

  function runOnboardingPrimaryAction() {
    return Effect.gen(function* () {
      const snapshot = startup()

      if (!snapshot) return

      const step = onboardingStep(snapshot)
      setMessage(onboardingBusyMessage(step))

      return yield* Effect.gen(function* () {
        if (step === 'auth') {
          yield* requiredRuntimeAction(runtime.startBrowserLogin, 'Browser login is unavailable.')()
        } else if (step === 'workspace') {
          const workspaces = snapshot.workspaces ?? []
          const workspace = workspaces[onboardingIndex()]

          if (workspace)
            yield* requiredRuntimeAction(runtime.selectWorkspace, 'Workspace selection is unavailable.')(workspace)
          else
            yield* requiredRuntimeAction(
              runtime.createWorkspace,
              'Workspace creation is unavailable.'
            )(snapshot.defaultWorkspaceName ?? 'My Workspace')
        } else if (step === 'team') {
          const teams = snapshot.teams ?? []
          const team = teams[onboardingIndex()]

          if (team) yield* requiredRuntimeAction(runtime.selectTeam, 'Team selection is unavailable.')(team)
          else
            yield* requiredRuntimeAction(
              runtime.createTeam,
              'Team creation is unavailable.'
            )(snapshot.defaultTeamName ?? 'Kitman Team')
        } else if (step === 'mcp') {
          const profiles = snapshot.mcpProfiles ?? []
          const profile = profiles[onboardingIndex()]

          if (profile) yield* requiredRuntimeAction(runtime.setupMcp, 'MCP setup is unavailable.')(profile)
          else yield* requiredRuntimeAction(runtime.skipMcp, 'MCP skip is unavailable.')()
        } else {
          yield* loadTeam()

          return
        }

        yield* loadInitialState()
      }).pipe(
        Effect.catchCause(cause =>
          Effect.sync(() => {
            const error = Cause.squash(cause)

            setMessage(`Setup failed: ${errorMessage(error)}`)
          })
        )
      )
    })
  }

  function loadTeam(preferredTaskId?: string) {
    return Effect.gen(function* () {
      setPhase('loading')
      setMessage('Loading active Team...')
      detailsRequestId += 1
      setAnswerEditing(false)
      setReadyOverlay('none')
      setDetails(undefined)

      yield* Effect.gen(function* () {
        const snapshot = yield* runtime.loadTeam()
        setApiUrl(snapshot.apiUrl)
        setWorkspaceId(snapshot.workspaceId ?? snapshot.tasks[0]?.workspaceId ?? workspaceId())
        setTeamId(snapshot.teamId)
        setTasks(snapshot.tasks)

        const visibleTasks = filterBoardTasks(snapshot.tasks, boardFilter())
        const selection = taskSelection(visibleTasks, preferredTaskId ?? selectedTaskId(), selectedIndex())
        setSelectedIndex(selection.index)
        setSelectedTaskId(selection.taskId)
        setPhase('ready')
        setMessage(teamLoadedMessage(snapshot.tasks.length, visibleTasks.length, boardFilter()))
        fork(loadAgentsState())

        const selected = visibleTasks[selection.index]

        if (selected) yield* loadDetails(selected.id)
        else fork(syncLiveSubscriptions())
      }).pipe(
        Effect.catchCause(cause =>
          Effect.sync(() => {
            const error = Cause.squash(cause)

            setPhase('error')
            setMessage(errorMessage(error))
          })
        )
      )
    })
  }

  function openContextSwitcher() {
    return Effect.gen(function* () {
      setContextSwitchMode('workspace')
      setContextSwitchIndex(0)
      setReadyOverlay('switchContext')
      setMessage('Loading Workspace and Team choices...')
      yield* refreshContextSwitcher()
    })
  }

  function refreshContextSwitcher() {
    return Effect.asVoid(
      Effect.gen(function* () {
        const snapshot = yield* requiredRuntimeAction(runtime.loadStartup, 'Workspace/Team switcher is unavailable.')()

        setStartup(snapshot)
        setApiUrl(snapshot.apiUrl)
        setWorkspaceId(snapshot.workspaceId ?? '')
        setTeamId(snapshot.teamId ?? '')
        const count = contextSwitchChoices(snapshot, contextSwitchMode()).length
        setContextSwitchIndex(Math.max(0, Math.min(contextSwitchIndex(), count - 1)))
        setMessage('Switch Workspace or Team')
      }).pipe(
        Effect.catchCause(cause =>
          Effect.sync(() => {
            const error = Cause.squash(cause)

            setMessage(`Could not load Workspace/Team choices: ${errorMessage(error)}`)
          })
        )
      )
    )
  }

  function toggleContextSwitchMode() {
    setContextSwitchMode(contextSwitchMode() === 'workspace' ? 'team' : 'workspace')
    setContextSwitchIndex(0)
  }

  function moveContextSwitchSelection(delta: number) {
    const count = contextSwitchChoices(startup(), contextSwitchMode()).length

    if (count <= 1) return
    setContextSwitchIndex(Math.max(0, Math.min(contextSwitchIndex() + delta, count - 1)))
  }

  function selectContextSwitchChoice() {
    return Effect.gen(function* () {
      const snapshot = startup()

      if (!snapshot) return

      return yield* Effect.gen(function* () {
        if (contextSwitchMode() === 'workspace') {
          const workspace = snapshot.workspaces?.[contextSwitchIndex()]

          if (!workspace) {
            announce('No Workspace selected.')

            return
          }

          yield* requiredRuntimeAction(runtime.selectWorkspace, 'Workspace selection is unavailable.')(workspace)
          setContextSwitchMode('team')
          setContextSwitchIndex(0)
          yield* refreshContextSwitcher()
          announce(`Workspace selected: ${workspace.name}`)

          return
        }

        const team = snapshot.teams?.[contextSwitchIndex()]

        if (!team) {
          announce('No Team selected.')

          return
        }

        yield* requiredRuntimeAction(runtime.selectTeam, 'Team selection is unavailable.')(team)
        setReadyOverlay('none')
        setStartup(undefined)
        setSelectedTaskId(undefined)
        setSelectedIndex(0)
        yield* loadTeam()
        announce(`Team selected: ${team.name}`)
      }).pipe(
        Effect.catchCause(cause =>
          Effect.sync(() => {
            const error = Cause.squash(cause)

            announce(`Could not switch context: ${errorMessage(error)}`)
          })
        )
      )
    })
  }

  function openBoardFilter() {
    setBoardFilterDraft(boardFilter())
    setReadyOverlay('boardFilter')
    setMessage('Filter Tasks')
  }

  function applyBoardFilterFromDraft() {
    return Effect.gen(function* () {
      const query = boardFilterDraft().trim()
      setBoardFilter(query)
      setReadyOverlay('none')

      if (query.length === 0) {
        yield* clearBoardFilter()

        return
      }

      const visibleTasks = filterBoardTasks(tasks(), query)
      const selection = taskSelection(visibleTasks, selectedTaskId(), 0)
      setSelectedIndex(selection.index)
      setSelectedTaskId(selection.taskId)
      setDetails(undefined)

      const selected = visibleTasks[selection.index]

      if (selected) yield* loadDetails(selected.id)
      else fork(syncLiveSubscriptions())
      announce(`Filter applied: ${query}`)
    })
  }

  function clearBoardFilter() {
    return Effect.gen(function* () {
      setBoardFilterDraft('')
      setBoardFilter('')
      setReadyOverlay('none')
      const visibleTasks = filterBoardTasks(tasks(), '')
      const selection = taskSelection(visibleTasks, selectedTaskId(), selectedIndex())
      setSelectedIndex(selection.index)
      setSelectedTaskId(selection.taskId)
      setDetails(undefined)

      const selected = visibleTasks[selection.index]

      if (selected) yield* loadDetails(selected.id)
      else fork(syncLiveSubscriptions())
      announce('Filter cleared')
    })
  }

  function selectTask(nextIndex: number) {
    return Effect.gen(function* () {
      const items = boardTasks()

      if (items.length === 0) return

      const boundedIndex = Math.max(0, Math.min(nextIndex, items.length - 1))
      const selected = items[boundedIndex]

      if (!selected) return

      if (boundedIndex === selectedIndex() && selected.id === selectedTaskId()) return

      setSelectedIndex(boundedIndex)
      setSelectedTaskId(selected.id)
      setAnswerDraft('')
      setAnswerEditing(false)
      setReadyOverlay('none')
      setDetails(undefined)
      setMessage(`Loading ${selected.title}...`)
      yield* loadDetails(selected.id)
    })
  }

  function loadDetails(taskId: string) {
    return Effect.gen(function* () {
      const requestId = detailsRequestId + 1
      detailsRequestId = requestId

      return yield* Effect.gen(function* () {
        const loaded = yield* runtime.loadDetails(taskId)

        if (requestId !== detailsRequestId || selectedTask()?.id !== taskId) return

        setDetails(loaded)
        setMessage('Ready')
        fork(syncLiveSubscriptions())
      }).pipe(
        Effect.catchCause(cause =>
          Effect.sync(() => {
            const error = Cause.squash(cause)

            if (requestId !== detailsRequestId || selectedTask()?.id !== taskId) return

            setMessage(`Could not load Task details: ${errorMessage(error)}`)
          })
        )
      )
    })
  }

  function syncLiveSubscriptions() {
    return Effect.gen(function* () {
      const workspace = currentWorkspaceId()
      const team = teamId()

      if (!runtime.connectLive || workspace.length === 0 || team.length === 0) {
        if (!runtime.connectLive) setLiveState('disconnected')
        setLiveLastSyncAt(undefined)

        return
      }

      const requestId = liveSyncRequestId + 1
      liveSyncRequestId = requestId
      setLiveLastSyncAt(undefined)

      return yield* Effect.gen(function* () {
        const adapter = yield* ensureLiveAdapter(workspace, team)

        if (requestId !== liveSyncRequestId) return
        yield* adapter.sync({
          workspaceId: workspace,
          teamId: team,
          selectedTask: selectedTask(),
          dependencies: details()?.dependencies ?? [],
          contextPackIds: details()?.contextPacks?.map(contextPack => contextPack.contextPackId) ?? []
        })

        if (requestId === liveSyncRequestId) {
          setLiveState(adapter.state())
          setLiveLastSyncAt(wallClockDate().toISOString())
        }
      }).pipe(
        Effect.catchCause(() =>
          Effect.sync(() => {
            if (requestId === liveSyncRequestId) setLiveState('degraded')
          })
        )
      )
    })
  }

  function ensureLiveAdapter(workspace: string, team: string) {
    return Effect.gen(function* () {
      const key = `${workspace}:${team}`

      if (liveAdapter && liveAdapterScopeKey === key) return liveAdapter

      const generation = liveAdapterGeneration + 1
      liveAdapterGeneration = generation
      yield* disposeLiveAdapter(false)
      liveAdapterScopeKey = key
      setLiveState('connecting')

      const adapter = yield* requiredRuntimeAction(
        runtime.connectLive,
        'Live updates are unavailable.'
      )({
        workspaceId: workspace,
        teamId: team,
        onStateChange: setLiveState,
        onEvents: handleLiveEvents
      })

      if (generation !== liveAdapterGeneration || liveAdapterScopeKey !== key) {
        yield* Effect.ignore(adapter.dispose)

        return yield* new CliError({ message: 'Stale live adapter connection' })
      }

      liveAdapter = adapter

      return adapter
    })
  }

  function disposeLiveAdapter(invalidatePendingSync = true) {
    return Effect.gen(function* () {
      if (invalidatePendingSync) {
        liveSyncRequestId += 1
        liveAdapterGeneration += 1
      }

      setLiveLastSyncAt(undefined)
      const adapter = liveAdapter
      liveAdapter = undefined
      liveAdapterScopeKey = ''

      if (adapter) yield* Effect.ignore(adapter.dispose)
      setLiveState('disconnected')
    })
  }

  function handleLiveEvents(liveEvents: readonly LiveEvent[], snapshot: TuiLiveSnapshot) {
    if (liveEvents.length === 0) return
    applyLiveSnapshot(snapshot)

    const selectedId = selectedTask()?.id

    if (selectedId !== undefined && liveEvents.some(event => shouldReloadSelectedDetails(event, selectedId))) {
      fork(loadDetails(selectedId))

      return
    }

    if (liveEvents.some(shouldReloadTeam)) fork(loadTeam(selectedId))
  }

  function applyLiveSnapshot(snapshot: TuiLiveSnapshot) {
    const selectedId = selectedTaskId()
    const projectedTasks = tasks().map(task => applyTaskProjection(task, snapshot))
    const currentDetails = details()

    const nextDetails =
      currentDetails === undefined
        ? undefined
        : { ...currentDetails, task: applyTaskProjection(currentDetails.task, snapshot) }

    setTasks(projectedTasks)
    setDetails(nextDetails)

    const selection = taskSelection(filterBoardTasks(projectedTasks, boardFilter()), selectedId, selectedIndex())
    setSelectedIndex(selection.index)
    setSelectedTaskId(selection.taskId)
  }

  function applyTaskProjection(task: Task, snapshot: TuiLiveSnapshot): Task {
    const projection = snapshot.projections.tasks[task.id]

    if (projection === undefined) return task

    const updatedAt = projection.updatedAt

    return updatedAt !== undefined && task.updatedAt !== updatedAt ? { ...task, updatedAt } : task
  }

  function currentWorkspaceId() {
    return workspaceId() || selectedTask()?.workspaceId || details()?.task.workspaceId || tasks()[0]?.workspaceId || ''
  }

  function answerQuestion(questionEntryId: string, content: string) {
    return Effect.gen(function* () {
      const task = selectedTask()

      if (!task) return

      setMessage('Posting answer...')

      yield* Effect.gen(function* () {
        yield* runtime.answerQuestion(task.id, questionEntryId, content)
        setAnswerDraft('')
        setAnswerEditing(false)
        yield* loadDetails(task.id)
      }).pipe(
        Effect.catchCause(cause =>
          Effect.sync(() => {
            const error = Cause.squash(cause)

            setMessage(`Could not post answer: ${errorMessage(error)}`)
          })
        )
      )
    })
  }

  function confirmPastePreview() {
    return Effect.gen(function* () {
      const task = selectedTask()
      const preview = pastePreview()

      if (!task || preview === undefined) return

      return yield* Effect.gen(function* () {
        if (preview.kind === 'asset' || preview.kind === 'multiAsset') {
          announce(
            preview.paths.length === 1
              ? `Uploading ${fileName(preview.paths[0] ?? 'asset')}...`
              : `Uploading ${preview.paths.length} pasted assets...`
          )

          for (const path of preview.paths) {
            yield* requiredRuntimeAction(runtime.uploadAssetFromPath, 'Asset upload is unavailable.')(task.id, path)
          }

          setPastePreview(undefined)
          setReadyOverlay('none')
          yield* loadDetails(task.id)
          announce(preview.paths.length === 1 ? 'Pasted asset uploaded.' : 'Pasted assets uploaded.')

          return
        }

        if (preview.kind === 'link') {
          announce('Adding pasted Task link...')
          yield* requiredRuntimeAction(runtime.createTaskLink, 'Task link creation is unavailable.')(task.id, {
            kind: 'reference',
            url: preview.rawText
          })
          setPastePreview(undefined)
          setReadyOverlay('none')
          yield* loadDetails(task.id)
          announce('Pasted link added.')

          return
        }

        announce('Adding pasted Task thread note...')
        yield* requiredRuntimeAction(runtime.createTaskThreadEntry, 'Task thread entry creation is unavailable.')(
          task.id,
          { kind: 'note', content: preview.rawText }
        )
        setPastePreview(undefined)
        setReadyOverlay('none')
        yield* loadDetails(task.id)
        announce('Pasted text added to thread.')
      }).pipe(
        Effect.catchCause(cause =>
          Effect.sync(() => {
            const error = Cause.squash(cause)

            announce(`Could not apply paste: ${errorMessage(error)}`)
          })
        )
      )
    })
  }

  function uploadSelectedAssetFromPath() {
    return Effect.gen(function* () {
      const task = selectedTask()
      const path = uploadPathDraft().trim()

      if (!task || path.length === 0) return

      announce(`Uploading ${fileName(path)}...`)

      yield* Effect.gen(function* () {
        yield* requiredRuntimeAction(runtime.uploadAssetFromPath, 'Asset upload is unavailable.')(task.id, path)
        setUploadPathDraft('')
        setReadyOverlay('none')
        yield* loadDetails(task.id)
      }).pipe(
        Effect.catchCause(cause =>
          Effect.sync(() => {
            const error = Cause.squash(cause)

            setMessage(`Could not upload asset: ${errorMessage(error)}`)
          })
        )
      )
    })
  }

  function createSelectedTaskLinkFromDraft() {
    return Effect.gen(function* () {
      const task = selectedTask()
      const url = linkUrlDraft().trim()

      if (!task || url.length === 0) return

      if (!isHttpUrl(url)) {
        announce('Task link URL must start with http:// or https://.')

        return
      }

      announce('Adding Task link...')

      yield* Effect.gen(function* () {
        yield* requiredRuntimeAction(runtime.createTaskLink, 'Task link creation is unavailable.')(task.id, {
          kind: 'reference',
          url
        })
        setLinkUrlDraft('')
        setReadyOverlay('none')
        yield* loadDetails(task.id)
        announce('Task link added.')
      }).pipe(
        Effect.catchCause(cause =>
          Effect.sync(() => {
            const error = Cause.squash(cause)

            setMessage(`Could not add Task link: ${errorMessage(error)}`)
          })
        )
      )
    })
  }

  function createSelectedTaskThreadEntryFromDraft() {
    return Effect.gen(function* () {
      const task = selectedTask()
      const content = threadPasteDraft().trim()

      if (!task || content.length === 0) return

      announce('Adding Task thread note...')

      yield* Effect.gen(function* () {
        yield* requiredRuntimeAction(runtime.createTaskThreadEntry, 'Task thread entry creation is unavailable.')(
          task.id,
          { kind: 'note', content }
        )
        setThreadPasteDraft('')
        setReadyOverlay('none')
        yield* loadDetails(task.id)
        announce('Task thread note added.')
      }).pipe(
        Effect.catchCause(cause =>
          Effect.sync(() => {
            const error = Cause.squash(cause)

            setMessage(`Could not add Task thread note: ${errorMessage(error)}`)
          })
        )
      )
    })
  }

  function loadAgentsState() {
    return Effect.asVoid(
      Effect.gen(function* () {
        const loaded = yield* requiredRuntimeAction(runtime.loadAgents, 'Agent profile management is unavailable.')()
        setAgents(loaded)
        const configuredIndex = loaded.localProfiles.findIndex(profile => profile.configured)
        setSelectedAgentProfileIndex(Math.max(0, configuredIndex))

        if (message() === 'Loading Agent setup...') setMessage('Agents')
      }).pipe(
        Effect.catchCause(cause =>
          Effect.sync(() => {
            const error = Cause.squash(cause)

            setMessage(`Could not load Agent setup: ${errorMessage(error)}`)
          })
        )
      )
    )
  }

  function moveAgentProfileSelection(delta: number) {
    const profileCount = agents()?.localProfiles.length ?? 0

    if (profileCount === 0) return

    const nextIndex = Math.max(0, Math.min(selectedAgentProfileIndex() + delta, profileCount - 1))
    setSelectedAgentProfileIndex(nextIndex)
  }

  function configureLocalAgentProfile(profileId: string) {
    return Effect.gen(function* () {
      announce('Configuring local Agent...')

      yield* Effect.gen(function* () {
        yield* requiredRuntimeAction(runtime.configureLocalAgent, 'Local Agent setup is unavailable.')(profileId)
        yield* loadAgentsState()
        announce(`Local Agent profile set to ${profileId}.`)
      }).pipe(
        Effect.catchCause(cause =>
          Effect.sync(() => {
            const error = Cause.squash(cause)

            announce(`Could not configure local Agent: ${errorMessage(error)}`)
          })
        )
      )
    })
  }

  function focusWorkPanel(delta: number) {
    const currentIndex = WorkPanels.indexOf(focusedWorkPanel())
    const nextIndex = (Math.max(0, currentIndex) + delta + WorkPanels.length) % WorkPanels.length
    const panel = WorkPanels[nextIndex] ?? 'tasks'
    setFocusedWorkPanel(panel)
    announce(`Focused ${workPanelLabel(panel)} panel. PageUp/PageDown scroll.`)
  }

  function scrollWorkPanel(direction: string, amount = 6) {
    const panel = focusedWorkPanel()
    setWorkScrollOffsets(offsets => {
      const current = offsets[panel] ?? 0
      let next = current + amount

      if (direction === 'home') next = 0
      else if (direction === 'end') next = 999_999
      else if (direction === 'pageup') next = Math.max(0, current - amount)

      return { ...offsets, [panel]: next }
    })
    announce(`${workPanelLabel(panel)} scroll ${direction}`)
  }

  return (
    <box flexDirection="column" width="100%" height="100%" overflow="hidden" padding={1} gap={1}>
      <box flexDirection="column" flexShrink={0} border borderColor="cyan" padding={1} gap={0} title="Kitman">
        <text>Agent Orchestration TUI</text>
        <text>{`API ${apiUrl() || 'unresolved'} | Team ${teamId() || 'unresolved'}`}</text>
        <text>{`Live ${liveConnectionText(liveState())} | Last sync: ${liveSyncLabel(liveLastSyncAt(), liveNowMs())}`}</text>
        <text>{message()}</text>
        <text>{tabHelp(phase(), readyTab())}</text>
        <text>{keyHelp(phase(), readyTab(), tasks().length, hasOpenQuestion(), answerEditing())}</text>
      </box>

      <box flexDirection="column" flexGrow={1} flexShrink={1} overflow="hidden">
        <Switch
          fallback={
            <box border borderColor={phase() === 'error' ? 'red' : 'gray'} padding={1}>
              <text>{phase() === 'error' ? 'Could not load TUI.' : 'Loading...'}</text>
            </box>
          }
        >
          <Match when={phase() === 'onboarding'}>
            <OnboardingChecklist startup={startup()} selectedIndex={onboardingIndex()} />
          </Match>
          <Match when={phase() === 'ready'}>
            <Switch
              fallback={
                <TasksScreen
                  tasks={boardTasks()}
                  selectedTask={selectedTask()}
                  boardFilter={boardFilter()}
                  threadEntries={details()?.threadEntries ?? []}
                  links={details()?.links ?? []}
                  assets={details()?.assets ?? []}
                  dependencies={details()?.dependencies ?? []}
                  sessions={details()?.sessions ?? []}
                  sessionUpdates={details()?.sessionUpdates ?? []}
                  executionRecord={details()?.executionRecord}
                  contextPacks={details()?.contextPacks ?? []}
                  memories={details()?.memories ?? []}
                  proposals={details()?.proposals ?? []}
                  decisions={details()?.decisions ?? []}
                  repoBindings={details()?.repoBindings ?? []}
                  repoBindingsError={details()?.repoBindingsError}
                  liveState={liveState()}
                  answerDraft={answerDraft()}
                  answerEditing={answerEditing()}
                  focusedPanel={focusedWorkPanel()}
                  scrollOffsets={workScrollOffsets()}
                  onAnswerDraftChange={setAnswerDraft}
                  onAnswer={(questionEntryId, content) => {
                    fork(answerQuestion(questionEntryId, content))
                  }}
                />
              }
            >
              <Match when={readyOverlay() === 'help'}>
                <ShortcutOverview
                  sections={shortcutSections({
                    phase: phase(),
                    readyTab: readyTab(),
                    readyOverlay: readyOverlay(),
                    taskCount: tasks().length,
                    hasOpenQuestion: hasOpenQuestion(),
                    answerEditing: answerEditing()
                  })}
                />
              </Match>
              <Match when={readyOverlay() === 'actions'}>
                <TaskActions canCreateRepoBinding={runtime.createRepoBindingFromCurrentRepo !== undefined} />
              </Match>
              <Match when={readyOverlay() === 'upload'}>
                <UploadAssetPrompt uploadPath={uploadPathDraft()} onUploadPathChange={setUploadPathDraft} />
              </Match>
              <Match when={readyOverlay() === 'linkPaste'}>
                <LinkPastePrompt linkUrl={linkUrlDraft()} onLinkUrlChange={setLinkUrlDraft} />
              </Match>
              <Match when={readyOverlay() === 'threadPaste'}>
                <ThreadPastePrompt content={threadPasteDraft()} onContentChange={setThreadPasteDraft} />
              </Match>
              <Match when={readyOverlay() === 'pastePreview'}>
                <PastePreviewPrompt preview={pastePreview()} />
              </Match>
              <Match when={readyOverlay() === 'boardFilter'}>
                <BoardFilterPrompt
                  filterDraft={boardFilterDraft()}
                  currentFilter={boardFilter()}
                  onFilterDraftChange={setBoardFilterDraft}
                />
              </Match>
              <Match when={readyOverlay() === 'fullDetail'}>
                <FullTaskDetail details={details()} selectedTask={selectedTask()} />
              </Match>
              <Match when={readyOverlay() === 'switchContext'}>
                <ContextSwitcher
                  startup={startup()}
                  mode={contextSwitchMode()}
                  selectedIndex={contextSwitchIndex()}
                  activeWorkspaceId={workspaceId()}
                  activeTeamId={teamId()}
                />
              </Match>
              <Match when={readyTab() === 'agents'}>
                <AgentsScreen agents={agents()} selectedProfileIndex={selectedAgentProfileIndex()} />
              </Match>
            </Switch>
          </Match>
        </Switch>
      </box>
      <StatusEventStrip events={events()} />
    </box>
  )
}

export function createDefaultTuiRuntime(): KitmanTuiRuntime {
  let resolved: ResolvedRuntime | undefined

  const getRuntime = Effect.suspend(() =>
    resolved === undefined
      ? Effect.tap(resolveRuntime, runtime => Effect.sync(() => (resolved = runtime)))
      : Effect.succeed(resolved)
  )

  const forgetRuntime = Effect.sync(() => (resolved = undefined))

  const skipOnboardingStep = (key: 'mcpSkippedTeamIds', message: string) =>
    Effect.gen(function* () {
      const teamId = (yield* resolveSessionRuntime).config.activeTeamId

      if (!teamId) return yield* new CliError({ message })
      yield* markOnboardingTeamSkipped(key, teamId)
    })

  return {
    loadStartup: resolveStartupSnapshot,
    startBrowserLogin: () => startBrowserLogin,
    createWorkspace: name =>
      Effect.gen(function* () {
        const sessionRuntime = yield* resolveSessionRuntime
        const workspace = yield* sessionRuntime.client.createWorkspace({ name })
        yield* writeActiveWorkspace(sessionRuntime.apiUrl, workspace.id)
        yield* forgetRuntime
      }),
    selectWorkspace: workspace =>
      Effect.gen(function* () {
        const sessionRuntime = yield* resolveSessionRuntime
        yield* writeActiveWorkspace(sessionRuntime.apiUrl, workspace.id)
        yield* Effect.ignore(sessionRuntime.client.useWorkspace(workspace.id))
        yield* forgetRuntime
      }),
    createTeam: name =>
      Effect.gen(function* () {
        const sessionRuntime = yield* resolveSessionRuntime
        const workspaceId = sessionRuntime.config.activeWorkspaceId

        if (!workspaceId) return yield* new CliError({ message: 'Workspace must be selected before creating a Team.' })
        const team = yield* sessionRuntime.client.createTeam(workspaceId, { name })
        yield* writeActiveTeam(sessionRuntime.apiUrl, workspaceId, team.id)
        yield* forgetRuntime
      }),
    selectTeam: team =>
      Effect.gen(function* () {
        const sessionRuntime = yield* resolveSessionRuntime
        const workspaceId = sessionRuntime.config.activeWorkspaceId

        if (!workspaceId) return yield* new CliError({ message: 'Workspace must be selected before selecting a Team.' })

        yield* writeActiveTeam(sessionRuntime.apiUrl, workspaceId, team.id)
        yield* forgetRuntime
      }),
    setupMcp: profile =>
      Effect.gen(function* () {
        const sessionRuntime = yield* resolveSessionRuntime

        yield* setupMcpAgentCredential({
          apiUrl: sessionRuntime.apiUrl,
          session: sessionRuntime.session,
          toolName: profile.name
        })

        yield* writeDefaultMcpCredential(sessionRuntime.apiUrl, profile.name)
        yield* setDefaultAgentRuntimeProfile(profile.id)
      }),
    skipMcp: () => skipOnboardingStep('mcpSkippedTeamIds', 'Team must be selected before skipping MCP setup.'),
    createRepoBindingFromCurrentRepo: () =>
      Effect.gen(function* () {
        const runtime = yield* getRuntime

        return yield* runtime.client.createRepoBinding(runtime.workspaceId, {
          ...(yield* repoBindingInputFromCurrentRepo),
          teamId: runtime.teamId
        })
      }),
    loadTeam: () =>
      Effect.gen(function* () {
        const runtime = yield* getRuntime
        const listed = yield* runtime.client.listTasks(runtime.teamId)

        return {
          apiUrl: runtime.apiUrl,
          workspaceId: runtime.workspaceId,
          teamId: runtime.teamId,
          tasks: listed.items
        }
      }),
    loadAgents: () =>
      Effect.gen(function* () {
        const config = yield* loadAgentRuntimeConfig()

        const localProfiles = yield* Effect.forEach(
          listBuiltInLaunchProfiles(),
          profile =>
            Effect.map(commandAvailable(profile.command), installed => ({
              id: profile.id,
              name: profile.name,
              command: profile.command,
              configured: profile.id === config.profileId,
              installed
            })),
          { concurrency: 'unbounded' }
        )

        return { defaultProfileId: config.profileId, localProfiles, remoteAgents: [] }
      }),
    configureLocalAgent: profileId =>
      Effect.gen(function* () {
        const profile = listBuiltInLaunchProfiles().find(candidate => candidate.id === profileId)

        if (!profile) return yield* new CliError({ message: `Unknown Agent profile: ${profileId}` })

        if (profile.verification.invocation !== 'verified')
          return yield* new CliError({
            message: `${profile.name} cannot be launched because its invocation is unverified.`
          })

        if (!(yield* commandAvailable(profile.command)))
          return yield* new CliError({
            message: `${profile.name} command \`${profile.command}\` was not found on PATH.`
          })

        yield* setDefaultAgentRuntimeProfile(profile.id)
      }),
    connectLive: input =>
      Effect.map(getRuntime, runtime =>
        createDefaultTuiLiveAdapter({ ...input, apiUrl: runtime.apiUrl, token: runtime.accessToken })
      ),
    loadDetails: taskId => Effect.flatMap(getRuntime, runtime => loadTaskDetails(runtime, taskId)),
    answerQuestion: (taskId, questionEntryId, content) =>
      Effect.flatMap(getRuntime, runtime =>
        Effect.asVoid(runtime.client.answerQuestion(taskId, questionEntryId, content))
      ),
    createTaskLink: (taskId, input) => Effect.flatMap(getRuntime, runtime => runtime.client.createLink(taskId, input)),
    createTaskThreadEntry: (taskId, input) =>
      Effect.flatMap(getRuntime, runtime => runtime.client.createThreadEntry(taskId, input)),
    uploadAssetFromPath: (taskId, sourcePath) =>
      Effect.gen(function* () {
        const runtime = yield* getRuntime
        const bytes = yield* (yield* FileSystem.FileSystem).readFile(sourcePath)

        const input: TaskAssetCreate = {
          filename: (yield* Path.Path).basename(sourcePath),
          contentType: 'application/octet-stream',
          byteSize: bytes.byteLength,
          checksumSha256: digestSha256(bytes, 'hex')
        }

        const upload = yield* runtime.client.createAssetUpload(taskId, input)

        if (upload.upload.method !== 'PUT') return yield* new CliError({ message: 'Asset upload URL must use PUT' })

        yield* putPresignedAsset(
          {
            method: 'PUT',
            url: upload.upload.url,
            ...(upload.upload.headers === undefined ? undefined : { headers: upload.upload.headers })
          },
          bytes
        )

        yield* runtime.client.completeAssetUpload(upload.asset.id)
      })
  }
}

function loadTaskDetails(runtime: ResolvedRuntime, taskId: string) {
  return Effect.gen(function* () {
    const items = <A,>(effect: Effect.Effect<{ readonly items: readonly A[] }, Error>) =>
      Effect.orElseSucceed(effect, () => ({ items: [] }))

    const {
      task,
      threadEntries,
      links,
      assets,
      sessions,
      dependencies,
      executionRecord,
      taskMemories,
      teamMemories,
      kitMemories,
      proposals,
      decisions,
      contextPacks,
      repoBindingsResult
    } = yield* Effect.all(
      {
        task: runtime.client.getTask(taskId),
        threadEntries: runtime.client.listThreadEntries(taskId, { limit: 25 }),
        links: runtime.client.listLinks(taskId),
        assets: runtime.client.listAssets(taskId, { limit: 25 }),
        sessions: runtime.client.listSessions(taskId),
        dependencies: runtime.client.listDependencies(taskId),
        executionRecord: Effect.orElseSucceed(runtime.client.getExecutionRecord(taskId), () => undefined),
        taskMemories: items(
          runtime.client.listMemories(runtime.workspaceId, { scopeType: 'task', scopeId: taskId, limit: 25 })
        ),
        teamMemories: items(
          runtime.client.listMemories(runtime.workspaceId, {
            scopeType: 'team',
            scopeId: runtime.teamId,
            limit: 25
          })
        ),
        kitMemories: items(runtime.client.listMemories(runtime.workspaceId, { scopeType: 'kit', limit: 25 })),
        proposals: items(runtime.client.listProposals(runtime.teamId, { limit: 10 })),
        decisions: items(runtime.client.listDecisions('team', runtime.teamId, { status: 'active', limit: 10 })),
        contextPacks: Effect.forEach(
          ContextPackModes,
          mode => Effect.orElseSucceed(runtime.client.getLatestContextPack(taskId, { mode }), () => undefined),
          { concurrency: 'unbounded' }
        ),
        repoBindingsResult: Effect.match(runtime.client.listRepoBindings(runtime.workspaceId), {
          onFailure: error => ({ error: errorMessage(error), items: [] }),
          onSuccess: repoBindings => ({ error: undefined, items: repoBindings.items })
        })
      },
      { concurrency: 'unbounded' }
    )

    const sessionUpdateLists = yield* Effect.forEach(
      sessions.items.slice(0, 3),
      session => items(runtime.client.listSessionUpdates(session.id)),
      { concurrency: 'unbounded' }
    )

    return {
      task,
      threadEntries: threadEntries.items,
      links: links.items,
      assets: assets.items,
      dependencies: dependencies.items,
      sessions: sessions.items,
      sessionUpdates: sessionUpdateLists.flatMap(list => list.items),
      ...(executionRecord === undefined ? undefined : { executionRecord }),
      contextPacks: contextPacks.filter((pack): pack is ContextPackResult => pack !== undefined),
      memories: [...taskMemories.items, ...teamMemories.items, ...kitMemories.items],
      proposals: proposals.items,
      decisions: decisions.items,
      repoBindings: repoBindingsResult.items,
      ...(repoBindingsResult.error === undefined ? undefined : { repoBindingsError: repoBindingsResult.error })
    } satisfies TuiTaskDetails
  })
}

function ShortcutOverview(props: { readonly sections: readonly ShortcutSection[] }) {
  return (
    <box flexDirection="column" border borderColor="yellow" padding={1} gap={1} title="Shortcut overview">
      <For each={props.sections}>
        {section => (
          <box flexDirection="column" gap={1}>
            <text fg={OnboardingPalette.accent}>{section.title}</text>
            <For each={section.rows}>{row => <text>{row}</text>}</For>
          </box>
        )}
      </For>
    </box>
  )
}

function TaskActions(props: { readonly canCreateRepoBinding: boolean }) {
  return (
    <box flexDirection="column" border borderColor="yellow" padding={1} gap={1} title="Task actions">
      <text>s start local agent</text>
      {props.canCreateRepoBinding ? <text>b bind current git repo to Team</text> : null}
      <text>u upload asset from pasted path</text>
      <text>l add link from pasted URL</text>
      <text>t add thread note from paste</text>
      <text>Esc closes actions</text>
    </box>
  )
}

function UploadAssetPrompt(props: {
  readonly uploadPath: string
  readonly onUploadPathChange: (value: string) => void
}) {
  return (
    <box flexDirection="column" border borderColor="yellow" padding={1} gap={1} title="Upload asset">
      <text>Paste local asset path</text>
      <input
        focused
        width={100}
        value={props.uploadPath}
        placeholder="/path/to/file"
        onInput={value => props.onUploadPathChange(value)}
      />
      <text>Enter: upload asset Esc: back to actions</text>
    </box>
  )
}

function LinkPastePrompt(props: { readonly linkUrl: string; readonly onLinkUrlChange: (value: string) => void }) {
  return (
    <box flexDirection="column" border borderColor="yellow" padding={1} gap={1} title="Add Task link">
      <text>Paste a URL to attach as a Task link.</text>
      <input
        focused
        width={120}
        value={props.linkUrl}
        placeholder="https://example.com/reference"
        onInput={value => props.onLinkUrlChange(value)}
      />
      <text>Enter: add link Esc: back to actions</text>
    </box>
  )
}

function ThreadPastePrompt(props: { readonly content: string; readonly onContentChange: (value: string) => void }) {
  return (
    <box flexDirection="column" border borderColor="yellow" padding={1} gap={1} title="Add thread note">
      <text>Paste note text to append to the selected Task thread.</text>
      <input
        focused
        width={120}
        value={props.content}
        placeholder="Note from Slack, meeting, or clipboard"
        onInput={value => props.onContentChange(value)}
      />
      <text>Enter: add note Esc: back to actions</text>
    </box>
  )
}

function PastePreviewPrompt(props: { readonly preview: PastePreview | undefined }) {
  const preview = props.preview

  if (preview === undefined) {
    return (
      <box flexDirection="column" border borderColor="yellow" padding={1} gap={1} title="Paste preview">
        <text>No paste content available.</text>
        <text>Esc: close</text>
      </box>
    )
  }

  return (
    <box flexDirection="column" border borderColor="yellow" padding={1} gap={1} title="Paste preview">
      <text>{pastePreviewTitle(preview)}</text>
      <For each={pastePreviewRows(preview)}>{row => <text>{row}</text>}</For>
      <text>Enter: confirm action Esc: cancel without uploading or posting</text>
    </box>
  )
}

function BoardFilterPrompt(props: {
  readonly filterDraft: string
  readonly currentFilter: string
  readonly onFilterDraftChange: (value: string) => void
}) {
  return (
    <box flexDirection="column" border borderColor="yellow" padding={1} gap={1} title="Filter Tasks">
      <text>Filter by text, tag/milestone, status, priority, assignee, source, or due date.</text>
      <input
        focused
        width={100}
        value={props.filterDraft}
        placeholder="milestone:1.0 or urgent or ready"
        onInput={value => props.onFilterDraftChange(value)}
      />
      <text>{`Current filter: ${props.currentFilter || 'none'}`}</text>
      <text>Enter: apply filter Esc: cancel Esc on the Task list: clear active filter</text>
    </box>
  )
}

function FullTaskDetail(props: {
  readonly details: TuiTaskDetails | undefined
  readonly selectedTask: Task | undefined
}) {
  const task = () => props.details?.task ?? props.selectedTask
  const lines = () => fullTaskDetailLines(props.details, task())

  return (
    <box
      flexDirection="column"
      border
      borderColor="cyan"
      padding={1}
      gap={0}
      title="Full Task Detail"
      width="100%"
      height="100%"
      overflow="hidden"
    >
      <For each={lines()}>
        {line => (line.fg === undefined ? <text>{line.text}</text> : <text fg={line.fg}>{line.text}</text>)}
      </For>
    </box>
  )
}

function contextChoiceColor(selected: boolean, current: boolean) {
  if (selected) return OnboardingPalette.accent

  if (current) return OnboardingPalette.active

  return OnboardingPalette.foreground
}

function agentProfileMarker(configured: boolean, selected: boolean) {
  if (configured) return '[active]'

  return selected ? '[>]' : '[ ]'
}

function agentProfileStatus(id: string, installed: boolean) {
  if (id === 'custom') return 'placeholder'

  return installed ? 'installed' : 'missing'
}

function agentProfileColor(configured: boolean, selected: boolean) {
  if (configured) return OnboardingPalette.accent

  if (selected) return OnboardingPalette.active

  return OnboardingPalette.foreground
}

function ContextSwitcher(props: {
  readonly startup: TuiStartupSnapshot | undefined
  readonly mode: ContextSwitchMode
  readonly selectedIndex: number
  readonly activeWorkspaceId: string
  readonly activeTeamId: string
}) {
  const choices = () => contextSwitchChoices(props.startup, props.mode)

  return (
    <box flexDirection="column" border borderColor="yellow" padding={1} gap={1} title="Switch Workspace or Team">
      <text>{`Mode: ${props.mode === 'workspace' ? 'Workspace' : 'Team'}    W/P or Tab toggles`}</text>
      <text>{`Active Workspace: ${props.activeWorkspaceId || 'none'} | Active Team: ${props.activeTeamId || 'none'}`}</text>
      <box
        flexDirection="column"
        border
        borderColor="gray"
        padding={1}
        gap={0}
        title={props.mode === 'workspace' ? 'Workspaces' : 'Teams'}
      >
        <For
          each={choices()}
          fallback={
            <text fg={OnboardingPalette.muted}>
              {props.mode === 'workspace' ? 'No Workspaces available.' : 'No Teams available for this Workspace.'}
            </text>
          }
        >
          {(choice, index) => (
            <text
              fg={contextChoiceColor(index() === props.selectedIndex, choice.current)}
            >{`${index() === props.selectedIndex ? '>' : ' '} ${choice.label}`}</text>
          )}
        </For>
      </box>
      <text fg={OnboardingPalette.muted}>Enter: select j/k: move r: refresh Esc: close</text>
    </box>
  )
}

function StatusEventStrip(props: { readonly events: readonly string[] }) {
  if (props.events.length === 0) return null

  return (
    <box
      flexDirection="column"
      border
      borderColor="gray"
      backgroundColor={OnboardingPalette.panel}
      padding={1}
      gap={1}
      title="Recent activity"
    >
      <For each={props.events.slice(-3)}>{event => <text fg={OnboardingPalette.muted}>{event}</text>}</For>
    </box>
  )
}

function AgentsScreen(props: {
  readonly agents: TuiAgentsSnapshot | undefined
  readonly selectedProfileIndex: number
}) {
  return (
    <box
      flexDirection="column"
      border
      borderColor="cyan"
      backgroundColor={OnboardingPalette.surface}
      padding={1}
      gap={1}
      title="Local Agent Setup"
    >
      <text fg={OnboardingPalette.accent}>Choose a local harness</text>
      <text fg={OnboardingPalette.muted}>Enter sets selected profile. Number keys set directly.</text>
      <For each={props.agents?.localProfiles ?? []} fallback={<text>Loading local profiles...</text>}>
        {(profile, index) => {
          const selected = () => index() === props.selectedProfileIndex
          const marker = () => agentProfileMarker(profile.configured, selected())
          const status = () => agentProfileStatus(profile.id, profile.installed)

          return (
            <text fg={agentProfileColor(profile.configured, selected())}>
              {agentProfileLine(profile, index() + 1, marker(), status())}
            </text>
          )
        }}
      </For>
    </box>
  )
}

function fullTaskDetailLines(details: TuiTaskDetails | undefined, task: Task | undefined): readonly DetailLine[] {
  if (task === undefined) return [{ text: 'No Task selected.', fg: OnboardingPalette.muted }]

  const threadEntries = details?.threadEntries ?? []
  const links = details?.links ?? []
  const assets = details?.assets ?? []
  const dependencies = details?.dependencies ?? []
  const sessions = details?.sessions ?? []
  const sessionUpdates = details?.sessionUpdates ?? []
  const executionEntries = details?.executionRecord?.items ?? []
  const contextPacks = details?.contextPacks ?? []
  const memories = details?.memories ?? []
  const repoBindings = details?.repoBindings ?? []

  return [
    { text: `${task.title}`, fg: OnboardingPalette.accent },
    { text: 'Esc returns to the Tasks with this Task selected.', fg: OnboardingPalette.muted },
    sectionLine('Overview'),
    {
      text: `  ${task.taskKey} | ${task.state.name} | updated ${compactTimestamp(task.updatedAt)}`
    },
    { text: `  Labels: ${task.labels.length === 0 ? 'none' : task.labels.join(', ')}` },
    { text: `  Description: ${task.description ? compactText(task.description, 140) : 'none'}` },
    ...(task.promise === undefined ? [] : [{ text: `  Promise: ${task.promise}` }]),
    { text: `  Acceptance: ${task.acceptanceCriteria.length === 0 ? 'none' : task.acceptanceCriteria.join('; ')}` },
    ...(task.outOfScope === undefined ? [] : [{ text: `  Out of scope: ${task.outOfScope.join('; ')}` }]),
    sectionLine('Thread'),
    { text: `  Entries: ${threadEntries.length} | open questions: ${openQuestionIds(threadEntries).length}` },
    ...threadEntries.slice(0, 4).map(entry => ({
      text: `  ${entry.kind} | ${compactTimestamp(entry.createdAt)} | ${compactText(entry.content, 120)}`
    })),
    sectionLine('Assets'),
    { text: `  Assets: ${assets.length}` },
    ...assets
      .slice(0, 4)
      .map(asset => ({ text: `  ${asset.status} | ${asset.filename} | ${asset.contentType} | ${asset.byteSize} B` })),
    sectionLine('Links'),
    { text: `  Links: ${links.length}` },
    ...links.slice(0, 4).map(link => ({
      text: `  ${link.kind} | ${link.title ?? link.provider ?? 'untitled'} | ${compactText(link.url, 120)}`
    })),
    sectionLine('Dependencies'),
    { text: `  Built after: ${dependencies.length}` },
    ...dependencies.slice(0, 4).map(dependency => ({
      text: `  ${dependency.blockingTask.taskId ?? 'hidden'} | ${dependency.reason ?? 'no reason recorded'}`
    })),
    sectionLine('Sessions/Execution'),
    {
      text: `  Sessions: ${sessions.length} | Session updates: ${sessionUpdates.length} | Execution entries: ${executionEntries.length}`
    },
    ...sessions.slice(0, 3).map(session => ({
      text: `  session ${session.id} | ${session.status} | ${compactText(session.summary ?? 'no summary', 100)}`
    })),
    ...executionEntries.slice(0, 3).map(entry => ({ text: `  execution ${entry.kind} | ${entry.id}` })),
    sectionLine('Context/Memory'),
    {
      text: `  ContextPacks: ${contextPacks.length} | Memory: ${memories.length} | RepoBindings: ${repoBindings.length}`
    },
    ...contextPacks.slice(0, 4).map(pack => ({ text: `  ${pack.mode} | ${pack.contextPackId}` })),
    sectionLine('Activity'),
    {
      text: `  Created: ${compactTimestamp(task.createdAt)} | Updated: ${compactTimestamp(task.updatedAt)}`
    },
    ...sessionUpdates.slice(0, 4).map(update => ({
      text: `  update ${update.kind} | ${compactTimestamp(update.createdAt)} | ${compactText(update.content, 110)}`
    }))
  ]
}

function sectionLine(text: string): DetailLine {
  return { text, fg: OnboardingPalette.active }
}

function classifyPaste(text: string): PastePreview {
  if (isHttpUrl(text)) return { kind: 'link', rawText: text, paths: [] }

  const lines = splitList(text, '\n')

  if (lines.length > 0 && lines.every(looksLikeLocalPath)) {
    return { kind: lines.length === 1 ? 'asset' : 'multiAsset', rawText: text, paths: lines }
  }

  return { kind: 'text', rawText: text, paths: [] }
}

function looksLikeLocalPath(value: string) {
  return value.startsWith('/') || value.startsWith('./') || value.startsWith('../') || value.startsWith('~/')
}

function pastePreviewTitle(preview: PastePreview) {
  if (preview.kind === 'asset') return 'Pasted local file path detected.'

  if (preview.kind === 'multiAsset') return `Pasted ${preview.paths.length} local file paths detected.`

  if (preview.kind === 'link') return 'Pasted URL detected; default action is attach as Task link.'

  return 'Pasted text detected; default action is post to Task thread.'
}

function pastePreviewRows(preview: PastePreview): readonly string[] {
  if (preview.kind === 'asset' || preview.kind === 'multiAsset') {
    return preview.paths.slice(0, 6).map(path => `Asset: ${path}`)
  }

  if (preview.kind === 'link') return [`Link URL: ${preview.rawText}`]

  return [`Text: ${compactText(preview.rawText.replaceAll('\n', ' '), 160)}`]
}

function compactText(value: string, maxLength: number) {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 3)}...`
}

function agentProfileLine(profile: TuiAgentProfileChoice, position: number, marker: string, status: string) {
  return `${position}. ${marker} ${profile.name.padEnd(15)} ${status.padEnd(11)} \`${profile.command}\``
}

function OnboardingChecklist(props: {
  readonly startup: TuiStartupSnapshot | undefined
  readonly selectedIndex: number
}) {
  const startup = props.startup

  if (!startup) {
    return (
      <box
        flexShrink={0}
        flexDirection="column"
        border
        borderColor="gray"
        backgroundColor={OnboardingPalette.surface}
        paddingX={1}
        title="Kitman Setup"
      >
        <text flexShrink={0} fg={OnboardingPalette.accent}>
          Guided setup
        </text>
        <text flexShrink={0} fg={OnboardingPalette.foreground}>
          Checking Kitman setup...
        </text>
      </box>
    )
  }

  const step = onboardingStep(startup)
  const choices = onboardingChoices(startup)
  const progress = onboardingProgress(startup, step)

  return (
    <box
      flexShrink={0}
      flexDirection="column"
      border
      borderColor={step === 'complete' ? 'green' : 'cyan'}
      backgroundColor={OnboardingPalette.surface}
      paddingX={1}
      title="Kitman Setup"
    >
      <text flexShrink={0} fg={OnboardingPalette.accent}>
        Guided setup
      </text>
      <text flexShrink={0} fg={OnboardingPalette.foreground}>
        Welcome to Kitman
      </text>
      <text flexShrink={0} fg={OnboardingPalette.muted}>
        Agent-ready Teams in a few guided steps.
      </text>

      <box flexShrink={0} flexDirection="row" gap={1}>
        <box
          flexDirection="column"
          width="42%"
          border
          borderColor="gray"
          backgroundColor={OnboardingPalette.panel}
          paddingX={1}
          title="Progress"
        >
          <For each={progress}>
            {item => (
              <text
                flexShrink={0}
                fg={onboardingToneColor(item.tone)}
              >{`${item.marker} ${item.label.padEnd(13)} ${item.value}`}</text>
            )}
          </For>
        </box>

        <box
          flexDirection="column"
          width="58%"
          border
          borderColor={step === 'complete' ? 'green' : 'cyan'}
          backgroundColor={OnboardingPalette.panel}
          paddingX={1}
          title="Primary action"
        >
          <text flexShrink={0} fg={OnboardingPalette.foreground}>
            {onboardingActionTitle(step)}
          </text>
          <text flexShrink={0} fg={OnboardingPalette.muted}>
            {onboardingPrompt(step)}
          </text>
          {step === 'complete' ? (
            <text flexShrink={0} fg={OnboardingPalette.accent}>
              Agent-ready Team is prepared.
            </text>
          ) : null}
          {step === 'complete' ? <text flexShrink={0}>{`MCP: ${mcpStatusText(startup.mcp)}`}</text> : null}
          <box flexShrink={0} flexDirection="column" border borderColor="gray" paddingX={1} title="Choose">
            <For each={choices}>
              {(choice, index) => {
                const selected = () => index() === props.selectedIndex

                return selected() ? (
                  <text
                    flexShrink={0}
                    fg={OnboardingPalette.selectedForeground}
                    bg={OnboardingPalette.accent}
                  >{`> ${choice}`}</text>
                ) : (
                  <text flexShrink={0} fg={OnboardingPalette.foreground}>{`  ${choice}`}</text>
                )
              }}
            </For>
          </box>
          <text flexShrink={0} fg={OnboardingPalette.muted}>
            Enter: continue j/k or arrows select Q: quit
          </text>
        </box>
      </box>

      <box
        flexShrink={0}
        flexDirection="column"
        height={10}
        border
        borderColor="gray"
        backgroundColor={OnboardingPalette.panel}
        paddingX={1}
        title="Connection"
      >
        <text flexShrink={0}>{setupLine('Target', `${startup.apiUrl}  from ${startup.apiUrlSource}`)}</text>
        <text flexShrink={0}>{setupLine('API', apiStatusText(startup.api ?? 'not_checked'))}</text>
        <text flexShrink={0}>
          {setupLine('Account', startup.account === 'signed_in' ? 'signed in' : 'not signed in')}
        </text>
        <text flexShrink={0}>
          {setupLine('Workspace', startup.workspace === 'selected' ? 'selected' : 'not selected')}
        </text>
        <text flexShrink={0}>{setupLine('Team', startup.team === 'selected' ? 'selected' : 'not selected')}</text>
        <text flexShrink={0}>{setupLine('Agent MCP', mcpStatusText(startup.mcp))}</text>
        {startup.diagnostic ? (
          <text flexShrink={0}>{setupLine('Diagnostic', compactText(startup.diagnostic, 90))}</text>
        ) : undefined}
      </box>
    </box>
  )
}

function resolveStartupSnapshot() {
  return Effect.gen(function* () {
    const { config, envApiUrl, localConfig, userConfig } = yield* loadConfig
    const apiUrl = normalizeApiUrl(config.apiUrl)
    const auth = yield* readAuthStore()
    const storedSession = sessionForApi(auth, apiUrl)

    const base = {
      apiUrl,
      apiUrlSource: apiUrlSource(envApiUrl, localConfig, userConfig),
      defaultWorkspaceName: yield* defaultWorkspaceName,
      defaultTeamName: yield* defaultTeamName
    }

    const missingSetupSnapshot = (api?: 'unreachable', diagnostic?: string): TuiStartupSnapshot => ({
      ...base,
      ...(api ? { api } : undefined),
      ...(diagnostic ? { diagnostic } : undefined),
      account: 'missing',
      workspace: 'missing',
      team: 'missing',
      mcp: 'missing',
      workspaces: [],
      teams: [],
      mcpProfiles: []
    })

    if (!storedSession) return missingSetupSnapshot()

    return yield* Effect.gen(function* () {
      const session = yield* refreshTuiSessionIfNeeded(apiUrl, storedSession)
      const client = yield* createSdkClient({ apiUrl, session, clientId: ClientId })
      const workspaces = yield* client.listWorkspaces()
      const workspaceChoices = workspaces.items.map(workspaceChoice)
      const workspaceId = config.activeWorkspaceId

      if (!workspaceId) {
        return {
          ...base,
          account: 'signed_in',
          workspace: 'missing',
          team: 'missing',
          mcp: 'missing',
          workspaces: workspaceChoices,
          teams: [],
          mcpProfiles: []
        } satisfies TuiStartupSnapshot
      }

      const teams = yield* client.listTeams(workspaceId)
      const teamChoices = teams.items.map(teamChoice)
      const teamId = config.activeTeamId

      if (!teamId) {
        return {
          ...base,
          account: 'signed_in',
          workspace: 'selected',
          team: 'missing',
          mcp: 'missing',
          workspaceId,
          workspaces: workspaceChoices,
          teams: teamChoices,
          mcpProfiles: []
        } satisfies TuiStartupSnapshot
      }

      const credentialName = userConfig?.mcpCredentialName

      const hasMcpCredential = credentialName
        ? agentCredentialForApi(auth, apiUrl, credentialName) !== undefined
        : false

      let mcp: TuiStartupSnapshot['mcp'] = 'missing'

      if (skippedTeam(userConfig?.onboarding?.mcpSkippedTeamIds, teamId)) mcp = 'skipped'

      if (hasMcpCredential) mcp = 'configured'

      return {
        ...base,
        account: 'signed_in',
        workspace: 'selected',
        team: 'selected',
        mcp,
        workspaceId,
        teamId,
        workspaces: workspaceChoices,
        teams: teamChoices,
        mcpProfiles: mcpProfiles()
      } satisfies TuiStartupSnapshot
    }).pipe(
      Effect.catchCause(cause =>
        Effect.succeed(
          missingSetupSnapshot('unreachable', `Startup check failed: ${errorMessage(Cause.squash(cause))}`)
        )
      )
    )
  })
}

/** The signed-in session for the configured API, refreshed when it is about to expire. */
function requireTuiSession(apiUrl: string, notLoggedIn: string) {
  return Effect.gen(function* () {
    const storedSession = sessionForApi(yield* readAuthStore(), apiUrl)

    if (!storedSession) return yield* new CliError({ message: notLoggedIn })

    return yield* refreshTuiSessionIfNeeded(apiUrl, storedSession)
  })
}

const resolveSessionRuntime = Effect.gen(function* () {
  const { config } = yield* loadConfig
  const apiUrl = normalizeApiUrl(config.apiUrl)
  const session = yield* requireTuiSession(apiUrl, `Not logged in to ${apiUrl}.`)

  return {
    apiUrl,
    session,
    config,
    client: yield* createSdkClient({ apiUrl, session, clientId: ClientId })
  } satisfies ResolvedSessionRuntime
})

const startBrowserLogin = Effect.gen(function* () {
  const { config } = yield* loadConfig
  const apiUrl = normalizeApiUrl(config.apiUrl)
  const token = yield* browserLogin({ apiUrl, clientId: ClientId, onUrl: openBrowser })
  yield* storeSession(apiUrl, toStoredSession(token))
  yield* keepSignIn(apiUrl)
})

const resolveRuntime = Effect.gen(function* () {
  const { config } = yield* loadConfig
  const apiUrl = normalizeApiUrl(config.apiUrl)

  if (!config.activeWorkspaceId)
    return yield* new CliError({ message: 'No active Workspace. Run kitman workspace use <workspace>.' })

  if (!config.activeTeamId) return yield* new CliError({ message: 'No active Team. Run kitman team use <team>.' })

  const session = yield* requireTuiSession(apiUrl, `Not logged in to ${apiUrl}. Run kitman login --api-url ${apiUrl}.`)

  return {
    apiUrl,
    workspaceId: config.activeWorkspaceId,
    teamId: config.activeTeamId,
    accessToken: session.accessToken,
    client: createTuiClient(yield* createSdkClient({ apiUrl, session, clientId: ClientId }))
  } satisfies ResolvedRuntime
})

function refreshTuiSessionIfNeeded(apiUrl: string, session: StoredSession) {
  return Effect.gen(function* () {
    if (!session.refreshToken || !shouldRefresh(yield* currentDate, session.expiresAt)) return session

    return yield* refreshSession({ apiUrl, session, clientId: ClientId })
  })
}

function normalizeApiUrl(apiUrl: string) {
  return apiUrl.replace(/\/+$/g, '') || DefaultApiUrl
}

const LiveSelectedDetailsRefreshTypes = new Set<string>([
  LiveEventTypes.TaskDependencyCreated,
  LiveEventTypes.TaskThreadEntryCreated,
  LiveEventTypes.TaskQuestionPosted,
  LiveEventTypes.TaskAnswerPosted,
  LiveEventTypes.SessionCreated,
  LiveEventTypes.SessionUpdateCreated,
  LiveEventTypes.SessionEnded,
  LiveEventTypes.TaskAssetCreated,
  LiveEventTypes.TaskAssetAvailable,
  LiveEventTypes.TaskAssetDeleted,
  LiveEventTypes.TaskLinkCreated,
  LiveEventTypes.TaskLinkDeleted,
  LiveEventTypes.ContextPackCreated,
  LiveEventTypes.ContextPackInvalidated
])

const LiveTeamRefreshTypes = new Set<string>([LiveEventTypes.TaskCreated, LiveEventTypes.TaskUpdated])

function shouldReloadSelectedDetails(event: LiveEvent, selectedTaskId: string) {
  return event.taskid === selectedTaskId && LiveSelectedDetailsRefreshTypes.has(event.type)
}

function shouldReloadTeam(event: LiveEvent) {
  return LiveTeamRefreshTypes.has(event.type)
}

function filterBoardTasks(items: readonly Task[], query: string): readonly Task[] {
  const normalized = query.trim().toLocaleLowerCase()

  if (normalized.length === 0) return items

  const terms = splitList(normalized, ' ')

  return items.filter(task => terms.every(term => taskMatchesBoardFilterTerm(task, term)))
}

function taskMatchesBoardFilterTerm(task: Task, term: string) {
  const haystack = [
    task.title,
    task.description ?? '',
    task.state.name,
    task.taskKey,
    task.labels.join(' '),
    task.acceptanceCriteria.join(' '),
    task.promise ?? '',
    task.outOfScope?.join(' ') ?? ''
  ]
    .join(' ')
    .toLocaleLowerCase()

  return haystack.includes(term)
}

function teamLoadedMessage(totalCount: number, visibleCount: number, filter: string) {
  if (totalCount === 0) return 'No Tasks found for the active Team.'

  if (filter.length === 0) return 'Ready'

  return `Filter applied: ${filter} | ${visibleCount}/${totalCount} Tasks visible`
}

function taskSelection(items: readonly Task[], preferredTaskId: string | undefined, currentIndex: number) {
  const preferredIndex = preferredTaskId === undefined ? -1 : items.findIndex(task => task.id === preferredTaskId)
  let index = Math.min(currentIndex, items.length - 1)

  if (items.length === 0) index = 0

  if (preferredIndex >= 0) index = preferredIndex
  const taskId = items[index]?.id

  return taskId === undefined ? { index } : { index, taskId }
}

function splitList(value: string, separator: string) {
  return value
    .split(separator)
    .map(item => item.trim())
    .filter(item => item.length > 0)
}

function liveConnectionText(state: TuiLiveConnectionState) {
  if (state === 'caught_up') return 'caught up'

  return state
}

function liveSyncLabel(lastSyncAt: string | undefined, nowMs: number) {
  if (lastSyncAt === undefined) return 'never'
  const parsed = toDate(lastSyncAt)

  if (Number.isNaN(parsed.getTime())) return 'unknown'

  const elapsedSeconds = Math.max(0, Math.floor((nowMs - parsed.getTime()) / 1000))

  if (elapsedSeconds < 5) return 'just now'

  if (elapsedSeconds < 60) return `${elapsedSeconds}s ago`

  if (elapsedSeconds < 60 * 60) return `${Math.floor(elapsedSeconds / 60)}m ago`

  if (elapsedSeconds < 24 * 60 * 60) return `${Math.floor(elapsedSeconds / (60 * 60))}h ago`

  return `${Math.floor(elapsedSeconds / (24 * 60 * 60))}d ago`
}

function isStartupComplete(startup: TuiStartupSnapshot) {
  return (
    startup.account === 'signed_in' &&
    startup.workspace === 'selected' &&
    startup.team === 'selected' &&
    startup.mcp !== 'missing'
  )
}

function onboardingStep(startup: TuiStartupSnapshot): OnboardingStep {
  if (startup.account !== 'signed_in') return 'auth'

  if (startup.workspace !== 'selected') return 'workspace'

  if (startup.team !== 'selected') return 'team'

  if (startup.mcp === 'missing') return 'mcp'

  return 'complete'
}

function onboardingActionTitle(step: OnboardingStep) {
  if (step === 'auth') return 'Sign in without leaving the TUI path.'

  if (step === 'workspace') return 'Choose where this work will live.'

  if (step === 'team') return 'Pick the Team boundary for this repo.'

  if (step === 'mcp') return 'Connect your preferred agent harness.'

  return 'Open the operator console.'
}

function onboardingPrompt(step: OnboardingStep) {
  if (step === 'auth') return 'Opening browser signs you in or creates your Kitman account.'

  if (step === 'workspace') return 'Choose a Workspace or create the recommended default.'

  if (step === 'team') return 'Choose a Team or create one for this directory.'

  if (step === 'mcp') return 'Set up Kitman MCP for a supported harness, or skip for now.'

  return "You're ready."
}

function onboardingBusyMessage(step: OnboardingStep) {
  if (step === 'auth') return 'Waiting for browser login...'

  if (step === 'workspace') return 'Setting up Workspace...'

  if (step === 'team') return 'Setting up Team...'

  if (step === 'mcp') return 'Setting up MCP...'

  return 'Opening Team...'
}

function onboardingChoiceCount(startup: TuiStartupSnapshot | undefined) {
  return onboardingChoices(startup).length
}

function onboardingChoices(startup: TuiStartupSnapshot | undefined): readonly string[] {
  if (!startup) return []
  const step = onboardingStep(startup)

  if (step === 'auth') return ['Opening browser']

  if (step === 'workspace') {
    const workspaces = startup.workspaces ?? []

    if (workspaces.length === 0) return [`Create Workspace: ${startup.defaultWorkspaceName ?? 'My Workspace'}`]

    return [
      ...workspaces.map(workspace => workspace.name),
      `Create Workspace: ${startup.defaultWorkspaceName ?? 'My Workspace'}`
    ]
  }

  if (step === 'team') {
    const teams = startup.teams ?? []

    if (teams.length === 0) return [`Create Team: ${startup.defaultTeamName ?? 'Kitman Team'}`]

    return [...teams.map(team => team.name), `Create Team: ${startup.defaultTeamName ?? 'Kitman Team'}`]
  }

  if (step === 'mcp')
    return [
      ...(startup.mcpProfiles ?? []).map(profile => `${profile.name}${profile.verified ? '' : ' (unverified)'}`),
      'Skip MCP setup'
    ]

  return ['Open Team']
}

function contextSwitchChoices(
  startup: TuiStartupSnapshot | undefined,
  mode: ContextSwitchMode
): readonly { readonly label: string; readonly current: boolean }[] {
  if (!startup) return []

  if (mode === 'workspace') {
    return (startup.workspaces ?? []).map(workspace => ({
      label: `${workspace.name}${workspace.id === startup.workspaceId ? ' (current)' : ''}`,
      current: workspace.id === startup.workspaceId
    }))
  }

  return (startup.teams ?? []).map(team => ({
    label: `${team.name}${team.id === startup.teamId ? ' (current)' : ''}`,
    current: team.id === startup.teamId
  }))
}

function onboardingProgress(startup: TuiStartupSnapshot, currentStep: OnboardingStep) {
  return [
    onboardingProgressItem(
      'Account',
      startup.account === 'signed_in' ? 'signed in' : 'not signed in',
      'auth',
      currentStep,
      startup.account === 'signed_in'
    ),
    onboardingProgressItem(
      'Workspace',
      startup.workspace === 'selected' ? 'selected' : 'not selected',
      'workspace',
      currentStep,
      startup.workspace === 'selected'
    ),
    onboardingProgressItem(
      'Team',
      startup.team === 'selected' ? 'selected' : 'not selected',
      'team',
      currentStep,
      startup.team === 'selected'
    ),
    onboardingProgressItem(
      'Agent MCP',
      mcpStatusText(startup.mcp),
      'mcp',
      currentStep,
      startup.mcp === 'configured' || startup.mcp === 'skipped'
    )
  ]
}

function onboardingProgressItem(
  label: string,
  value: string,
  step: OnboardingStep,
  currentStep: OnboardingStep,
  complete: boolean
) {
  let tone: OnboardingTone = 'pending'
  let marker = '[ ]'

  if (step === currentStep) {
    tone = 'active'
    marker = '[>]'
  }

  if (complete) {
    tone = 'complete'
    marker = '[x]'
  }

  return { label, marker, tone, value }
}

function onboardingToneColor(tone: OnboardingTone) {
  if (tone === 'complete') return OnboardingPalette.accent

  if (tone === 'active') return OnboardingPalette.active

  return OnboardingPalette.muted
}

function requiredRuntimeAction<Args extends readonly unknown[], A>(
  action: ((...args: Args) => TuiEffect<A>) | undefined,
  message: string
) {
  return (...args: Args): TuiEffect<A> => (action ? action(...args) : Effect.fail(new CliError({ message })))
}

/** The last segment of a local path, for status messages. */
function fileName(path: string) {
  return path.slice(path.lastIndexOf('/') + 1)
}

function tabHelp(phase: TuiPhase, readyTab: ReadyTab) {
  if (phase !== 'ready') return ''

  if (readyTab === 'agents') return 'View: Agents | W Tasks'

  return 'View: Tasks | G Agents'
}

function keyHelp(
  phase: TuiPhase,
  readyTab: ReadyTab,
  taskCount: number,
  hasOpenQuestion: boolean,
  answerEditing: boolean
) {
  if (phase === 'ready' && taskCount === 0) return 'Keys: ? help | o switch Team | / filter | r refresh | q quit'

  if (phase === 'ready' && answerEditing)
    return 'Keys: type answer draft | Alt+Enter posts answer | Esc stop editing | Ctrl-C quit'

  if (phase === 'ready' && readyTab === 'agents')
    return 'Keys: j/k choose profile | Enter or 1-5 set profile | ? help | r refresh | q quit'
  const answer = phase === 'ready' && hasOpenQuestion ? ' | a answer' : ''

  return `Keys: j/k select | Enter detail${answer} | x actions | Tab focus panel | ? all keys | q quit`
}

function workPanelLabel(panel: WorkPanel) {
  if (panel === 'tasks') return 'Tasks'

  if (panel === 'detail') return 'Detail'

  if (panel === 'thread') return 'Thread'

  if (panel === 'answer') return 'Q&A'

  if (panel === 'links') return 'Links'

  return 'Assets'
}

function shortcutSections(input: {
  readonly phase: TuiPhase
  readonly readyTab: ReadyTab
  readonly readyOverlay: ReadyOverlay
  readonly taskCount: number
  readonly hasOpenQuestion: boolean
  readonly answerEditing: boolean
}): readonly ShortcutSection[] {
  const globalRows = ['? help', 'r refresh current view', 'q quit']

  if (input.phase !== 'ready') return [{ title: 'Global', rows: globalRows }]

  if (input.answerEditing) {
    return [
      { title: 'Answer mode', rows: ['Alt+Enter post answer', 'Esc stop editing', 'Ctrl+C quit or confirm quit'] },
      { title: 'Global', rows: globalRows }
    ]
  }

  if (input.readyOverlay === 'upload')
    return [
      { title: 'Upload asset', rows: ['Enter upload pasted path', 'Esc back to Task actions'] },
      { title: 'Global', rows: globalRows }
    ]

  if (input.readyOverlay === 'linkPaste')
    return [
      { title: 'Add Task link', rows: ['Paste URL', 'Enter add link', 'Esc back to Task actions'] },
      { title: 'Global', rows: globalRows }
    ]

  if (input.readyOverlay === 'threadPaste')
    return [
      { title: 'Add thread note', rows: ['Paste note text', 'Enter add note', 'Esc back to Task actions'] },
      { title: 'Global', rows: globalRows }
    ]

  if (input.readyOverlay === 'pastePreview')
    return [
      { title: 'Paste preview', rows: ['Enter confirm explicit paste action', 'Esc cancel without upload/post'] },
      { title: 'Global', rows: globalRows }
    ]

  if (input.readyOverlay === 'boardFilter')
    return [
      {
        title: 'Task filter',
        rows: ['Type text, label, status, key, or source URL', 'Enter apply filter', 'Esc cancel']
      },
      { title: 'Global', rows: globalRows }
    ]

  if (input.readyOverlay === 'fullDetail')
    return [
      { title: 'Full Task detail', rows: ['Esc return to Tasks', 'Tab focus is restored on return'] },
      { title: 'Global', rows: globalRows }
    ]

  if (input.readyOverlay === 'switchContext')
    return [
      {
        title: 'Switch Workspace or Team',
        rows: ['W/P or Tab toggle lists', 'j/k choose', 'Enter select', 'r refresh', 'Esc close']
      },
      { title: 'Global', rows: globalRows }
    ]

  const workRows =
    input.taskCount === 0
      ? ['Tasks come from your tracker, a plan, or `kitman run start`', 'r refresh']
      : [
          'j/k or arrows browse Tasks',
          'Enter open full Task detail',
          '/ filter Tasks by text or label',
          'Esc clear the filter',
          'o switch Workspace or Team',
          'Tab focus scroll panels',
          'PageUp/PageDown scroll focused panel',
          'x Task actions',
          'x then b bind current git repo',
          'x then l paste Task link URL',
          'x then t paste thread note',
          input.hasOpenQuestion ? 'a answer open question' : 'a disabled: no open question',
          'g Agents view',
          'Shift+L Loops view'
        ]

  const agentRows = [
    'w Tasks view',
    'Shift+L Loops view',
    'j/k choose local Agent profile',
    'Enter or 1-5 set local Agent profile',
    'r refresh local Agent profiles'
  ]

  return input.readyTab === 'agents'
    ? [
        { title: 'Agents', rows: agentRows },
        { title: 'Tasks', rows: ['w Tasks view'] },
        { title: 'Global', rows: globalRows }
      ]
    : [
        { title: 'Tasks', rows: workRows },
        { title: 'Agents', rows: ['g Agents view'] },
        { title: 'Global', rows: globalRows }
      ]
}

function setupLine(label: string, value: string) {
  return `${label.padEnd(14)}${value}`
}

function apiStatusText(status: 'reachable' | 'unreachable' | 'not_checked') {
  if (status === 'reachable') return 'reachable'

  if (status === 'unreachable') return 'unreachable'

  return 'not checked'
}

function apiUrlSource(
  envApiUrl: string | undefined,
  localConfig: { readonly apiUrl?: string } | undefined,
  userConfig: { readonly apiUrl?: string } | undefined
) {
  if (envApiUrl !== undefined) return 'KITMAN_API_URL'

  if (localConfig?.apiUrl !== undefined) return '.kitman/config.json'

  if (userConfig?.apiUrl !== undefined) return 'user config'

  return 'default'
}

function mcpStatusText(status: TuiStartupSnapshot['mcp']) {
  if (status === 'configured') return 'configured'

  if (status === 'skipped') return 'skipped'

  return 'optional'
}

function workspaceChoice(workspace: Workspace): TuiWorkspaceChoice {
  return { id: workspace.id, name: workspace.name }
}

function teamChoice(team: TuiTeamChoice): TuiTeamChoice {
  return { id: team.id, name: team.name }
}

function mcpProfiles(): readonly TuiMcpProfile[] {
  return listBuiltInLaunchProfiles().map(profile => ({
    id: profile.id,
    name: profile.name,
    verified: profile.verification.mcp === 'verified'
  }))
}

const defaultWorkspaceName = Config.String('USER').pipe(
  Config.withDefault('My'),
  Effect.map(user => `${user}'s Workspace`)
)

const defaultTeamName = Path.Path.pipe(Effect.map(path => path.basename(path.resolve()) || 'Kitman Team'))

function skippedTeam(teamIds: readonly string[] | undefined, teamId: string) {
  return teamIds?.includes(teamId) === true
}

function updateUserConfig(update: (existing: CliConfig) => CliConfig) {
  return Effect.gen(function* () {
    yield* writeUserConfig(update((yield* readUserConfig()) ?? {}))
  })
}

function writeActiveWorkspace(apiUrl: string, workspaceId: string) {
  return updateUserConfig(({ activeTeamId: _activeTeamId, ...rest }) => ({
    ...rest,
    apiUrl,
    activeWorkspaceId: workspaceId
  }))
}

function writeActiveTeam(apiUrl: string, workspaceId: string, teamId: string) {
  return updateUserConfig(existing => ({
    ...existing,
    apiUrl,
    activeWorkspaceId: workspaceId,
    activeTeamId: teamId
  }))
}

function writeDefaultMcpCredential(apiUrl: string, credentialName: string) {
  return updateUserConfig(existing => ({
    ...existing,
    apiUrl,
    mcpCredentialName: existing.mcpCredentialName ?? credentialName
  }))
}

function markOnboardingTeamSkipped(key: 'mcpSkippedTeamIds', teamId: string) {
  return updateUserConfig(existing => {
    const onboarding = existing.onboarding ?? {}
    const current = onboarding[key] ?? []

    return {
      ...existing,
      onboarding: { ...onboarding, [key]: current.includes(teamId) ? current : [...current, teamId] }
    }
  })
}

function compactTimestamp(value: string) {
  return value.slice(0, 16).replace('T', ' ')
}

function isHttpUrl(value: string) {
  return value.startsWith('https://') || value.startsWith('http://')
}

function errorMessage<ErrorType>(error: ErrorType) {
  return error instanceof Error ? error.message : String(error)
}

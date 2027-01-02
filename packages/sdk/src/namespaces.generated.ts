import * as RuntimeType from '@kitman/core/runtime-type'
// Generated from operation-descriptor namespace paths. Do not edit by hand.
import type { KitmanClient } from './client'
import { publicOperationDescriptors } from './operations'

type ClientMethod<Name extends keyof KitmanClient> = KitmanClient[Name] extends (...args: infer A) => infer R
  ? (...args: A) => R
  : never

type NamespaceLeaf = (...args: never[]) => unknown

type NamespaceNode = { [segment: string]: NamespaceNode | NamespaceLeaf }

function isNamespaceNode<ValueType>(value: ValueType): value is ValueType & NamespaceNode {
  return RuntimeType.isObject(value) && value !== null && !RuntimeType.isFunction(value)
}

export interface KitmanSdkNamespaces {
  readonly lifecycle: { readonly capabilities: ClientMethod<'getLifecycleCapabilities'> }
  readonly auth: { readonly whoami: ClientMethod<'whoami'> }
  readonly me: {
    readonly getPreferences: ClientMethod<'getMyPreferences'>
    readonly updatePreferences: ClientMethod<'updateMyPreferences'>
    readonly push: {
      readonly get: ClientMethod<'getPushSettings'>
      readonly registerDevice: ClientMethod<'registerPushDevice'>
      readonly updateDevice: ClientMethod<'updatePushDevice'>
      readonly removeDevice: ClientMethod<'removePushDevice'>
    }
  }
  readonly workspaces: {
    readonly list: ClientMethod<'listWorkspaces'>
    readonly create: ClientMethod<'createWorkspace'>
    readonly update: ClientMethod<'updateWorkspace'>
    readonly transcriptRetention: {
      readonly get: ClientMethod<'getTranscriptRetention'>
      readonly set: ClientMethod<'setTranscriptRetention'>
    }
    readonly embedder: {
      readonly get: ClientMethod<'getWorkspaceEmbedder'>
      readonly set: ClientMethod<'setWorkspaceEmbedder'>
    }
    readonly modelRouting: ClientMethod<'getWorkspaceModelRouting'>
    readonly setup: ClientMethod<'getWorkspaceSetup'>
    readonly storage: ClientMethod<'getWorkspaceStorage'>
    readonly setStorage: ClientMethod<'setWorkspaceStorage'>
    readonly onboardingSeen: ClientMethod<'markOnboardingSeen'>
    readonly pairingCodes: {
      readonly mint: ClientMethod<'mintPairingCode'>
      readonly status: ClientMethod<'getPairingCodeStatus'>
    }
    readonly forgeConnections: {
      readonly startGithub: ClientMethod<'startGithubConnection'>
      readonly startGitlab: ClientMethod<'startGitlabConnection'>
      readonly connectWithToken: ClientMethod<'connectForgeWithToken'>
      readonly repositories: ClientMethod<'listForgeRepositories'>
      readonly groups: ClientMethod<'listForgeGroups'>
      readonly bindRepositories: ClientMethod<'bindForgeRepositories'>
    }
    readonly use: ClientMethod<'useWorkspace'>
  }
  readonly pairingCodes: {
    readonly redeem: ClientMethod<'redeemPairingCode'>
    readonly report: ClientMethod<'reportPairingProgress'>
  }
  readonly forgeConnections: {
    readonly completeGithub: ClientMethod<'completeGithubConnection'>
    readonly completeGitlab: ClientMethod<'completeGitlabConnection'>
  }
  readonly teams: {
    readonly list: ClientMethod<'listTeams'>
    readonly create: ClientMethod<'createTeam'>
    readonly get: ClientMethod<'getTeam'>
    readonly update: ClientMethod<'updateTeam'>
    readonly join: ClientMethod<'joinTeam'>
    readonly leave: ClientMethod<'leaveTeam'>
    readonly addMember: ClientMethod<'addTeamMember'>
    readonly removeMember: ClientMethod<'removeTeamMember'>
    readonly addState: ClientMethod<'addWorkflowState'>
    readonly updateState: ClientMethod<'updateWorkflowState'>
    readonly reorderStates: ClientMethod<'reorderWorkflowStates'>
    readonly deleteState: ClientMethod<'deleteWorkflowState'>
    readonly setDefaultState: ClientMethod<'setDefaultWorkflowState'>
    readonly setMilestoneMapping: ClientMethod<'setMilestoneMapping'>
    readonly setTriage: ClientMethod<'setTeamTriage'>
    readonly setTriageRotation: ClientMethod<'setTeamTriageRotation'>
  }
  readonly triageRules: {
    readonly list: ClientMethod<'listTriageRules'>
    readonly create: ClientMethod<'createTriageRule'>
    readonly update: ClientMethod<'updateTriageRule'>
    readonly setEnabled: ClientMethod<'setTriageRuleEnabled'>
    readonly reorder: ClientMethod<'reorderTriageRules'>
    readonly delete: ClientMethod<'deleteTriageRule'>
  }
  readonly teamTasks: {
    readonly list: ClientMethod<'listTeamTasks'>
    readonly board: ClientMethod<'getTeamTaskBoard'>
    readonly create: ClientMethod<'createTeamTask'>
    readonly createForLoop: ClientMethod<'createTeamTaskForLoop'>
    readonly get: ClientMethod<'getTeamTask'>
    readonly edit: ClientMethod<'editTeamTask'>
    readonly changeState: ClientMethod<'changeTeamTaskState'>
    readonly setPriority: ClientMethod<'setTeamTaskPriority'>
    readonly assign: ClientMethod<'assignTeamTask'>
    readonly unassign: ClientMethod<'unassignTeamTask'>
    readonly setRepository: ClientMethod<'setTeamTaskRepository'>
    readonly addLabels: ClientMethod<'addTeamTaskLabels'>
    readonly removeLabels: ClientMethod<'removeTeamTaskLabels'>
    readonly setType: ClientMethod<'setTeamTaskType'>
    readonly setTypes: ClientMethod<'setTeamTasksType'>
    readonly plan: ClientMethod<'planTeamTask'>
    readonly reorder: ClientMethod<'reorderTeamTask'>
    readonly search: ClientMethod<'searchTeamTasks'>
    readonly setParent: ClientMethod<'setTeamTaskParent'>
    readonly subTasks: ClientMethod<'listTeamTaskSubTasks'>
    readonly relations: {
      readonly list: ClientMethod<'listTeamTaskRelations'>
      readonly add: ClientMethod<'addTeamTaskRelation'>
      readonly remove: ClientMethod<'removeTeamTaskRelation'>
    }
    readonly suggestions: {
      readonly list: ClientMethod<'listTaskRelationSuggestions'>
      readonly accept: ClientMethod<'acceptTaskRelationSuggestion'>
      readonly dismiss: ClientMethod<'dismissTaskRelationSuggestion'>
    }
    readonly previewMove: ClientMethod<'previewTeamTaskMove'>
    readonly move: ClientMethod<'moveTeamTask'>
    readonly batch: ClientMethod<'batchTeamTasks'>
    readonly markDuplicate: ClientMethod<'markTeamTaskDuplicate'>
    readonly triage: {
      readonly list: ClientMethod<'listTriage'>
      readonly accept: ClientMethod<'acceptTriageTask'>
      readonly decline: ClientMethod<'declineTriageTask'>
      readonly snooze: ClientMethod<'snoozeTriageTask'>
      readonly unsnooze: ClientMethod<'unsnoozeTriageTask'>
    }
    readonly history: ClientMethod<'getTeamTaskHistory'>
  }
  readonly savedViews: {
    readonly list: ClientMethod<'listSavedViews'>
    readonly create: ClientMethod<'createSavedView'>
    readonly get: ClientMethod<'getSavedView'>
    readonly update: ClientMethod<'updateSavedView'>
    readonly star: ClientMethod<'starSavedView'>
    readonly delete: ClientMethod<'deleteSavedView'>
    readonly run: ClientMethod<'runSavedView'>
  }
  readonly taskTemplates: {
    readonly list: ClientMethod<'listTaskTemplates'>
    readonly create: ClientMethod<'createTaskTemplate'>
    readonly update: ClientMethod<'updateTaskTemplate'>
    readonly delete: ClientMethod<'deleteTaskTemplate'>
  }
  readonly taskTypes: {
    readonly list: ClientMethod<'listTaskTypes'>
    readonly create: ClientMethod<'createTaskType'>
    readonly update: ClientMethod<'updateTaskType'>
    readonly setDefault: ClientMethod<'setDefaultTaskType'>
    readonly remove: ClientMethod<'removeTaskType'>
  }
  readonly labels: {
    readonly list: ClientMethod<'listLabels'>
    readonly create: ClientMethod<'createLabel'>
    readonly update: ClientMethod<'updateLabel'>
    readonly delete: ClientMethod<'deleteLabel'>
  }
  readonly missions: {
    readonly list: ClientMethod<'listMissions'>
    readonly create: ClientMethod<'createMission'>
    readonly get: ClientMethod<'getMission'>
    readonly update: ClientMethod<'updateMission'>
    readonly delete: ClientMethod<'deleteMission'>
    readonly progress: ClientMethod<'getMissionProgress'>
    readonly activity: ClientMethod<'listMissionActivity'>
    readonly release: ClientMethod<'releaseMission'>
    readonly tasks: ClientMethod<'listMissionTasks'>
    readonly updates: {
      readonly list: ClientMethod<'listMissionUpdates'>
      readonly autopost: ClientMethod<'setMissionAutoPost'>
      readonly autopostStatus: ClientMethod<'getMissionAutoPost'>
    }
    readonly deliveryGrant: {
      readonly get: ClientMethod<'getMissionDeliveryGrant'>
      readonly set: ClientMethod<'setMissionDeliveryGrant'>
      readonly revoke: ClientMethod<'revokeMissionDeliveryGrant'>
      readonly acts: ClientMethod<'listMissionDeliveryGrantActs'>
    }
    readonly drafts: ClientMethod<'listMissionDrafts'>
    readonly postDraft: ClientMethod<'postMissionDraft'>
    readonly discardDraft: ClientMethod<'discardMissionDraft'>
    readonly draftDecision: ClientMethod<'getMissionDraftDecision'>
    readonly addMilestone: ClientMethod<'createMilestone'>
    readonly updateMilestone: ClientMethod<'updateMilestone'>
    readonly reorderMilestones: ClientMethod<'reorderMilestones'>
    readonly deleteMilestone: ClientMethod<'deleteMilestone'>
    readonly pm: {
      readonly show: ClientMethod<'showMissionPm'>
      readonly start: ClientMethod<'startMissionPm'>
      readonly stop: ClientMethod<'stopMissionPm'>
    }
    readonly addMember: ClientMethod<'addMissionMember'>
    readonly removeMember: ClientMethod<'removeMissionMember'>
  }
  readonly visions: {
    readonly list: ClientMethod<'listVisions'>
    readonly create: ClientMethod<'createVision'>
    readonly get: ClientMethod<'getVision'>
    readonly update: ClientMethod<'updateVision'>
    readonly delete: ClientMethod<'deleteVision'>
    readonly linkMission: ClientMethod<'linkVisionMission'>
    readonly unlinkMission: ClientMethod<'unlinkVisionMission'>
    readonly pm: {
      readonly show: ClientMethod<'showVisionPm'>
      readonly start: ClientMethod<'startVisionPm'>
      readonly stop: ClientMethod<'stopVisionPm'>
      readonly shape: ClientMethod<'requestVisionPmProposals'>
    }
    readonly addMember: ClientMethod<'addVisionMember'>
    readonly removeMember: ClientMethod<'removeVisionMember'>
    readonly measures: {
      readonly list: ClientMethod<'listVisionMeasures'>
      readonly add: ClientMethod<'addVisionMeasure'>
      readonly update: ClientMethod<'updateVisionMeasure'>
      readonly remove: ClientMethod<'deleteVisionMeasure'>
      readonly record: ClientMethod<'recordVisionMeasure'>
    }
  }
  readonly myTasks: {
    readonly assigned: ClientMethod<'listMyAssignedTasks'>
    readonly created: ClientMethod<'listMyCreatedTasks'>
    readonly subscribed: ClientMethod<'listMySubscribedTasks'>
  }
  readonly kits: {
    readonly uploadBundle: ClientMethod<'uploadKitBundle'>
    readonly plan: ClientMethod<'planKit'>
    readonly deploy: ClientMethod<'deployKit'>
    readonly dev: ClientMethod<'createDevKit'>
    readonly list: ClientMethod<'listKits'>
    readonly get: ClientMethod<'getKit'>
    readonly remove: ClientMethod<'removeKit'>
    readonly installs: {
      readonly list: ClientMethod<'listKitInstalls'>
      readonly preview: ClientMethod<'previewKitInstall'>
      readonly add: ClientMethod<'addKitInstall'>
      readonly pin: ClientMethod<'pinKitInstall'>
      readonly unpin: ClientMethod<'unpinKitInstall'>
      readonly remove: ClientMethod<'removeKitInstall'>
    }
    readonly owner: { readonly list: ClientMethod<'listOwnerKits'> }
    readonly chain: {
      readonly get: ClientMethod<'getKitChain'>
      readonly setup: ClientMethod<'getKitSetup'>
    }
    readonly bindings: {
      readonly list: ClientMethod<'listDeployBindings'>
      readonly create: ClientMethod<'createDeployBinding'>
      readonly delete: ClientMethod<'deleteDeployBinding'>
    }
  }
  readonly networkHosts: {
    readonly list: ClientMethod<'listNetworkHosts'>
    readonly add: ClientMethod<'addNetworkHost'>
    readonly remove: ClientMethod<'removeNetworkHost'>
  }
  readonly claims: {
    readonly list: ClientMethod<'listClaims'>
    readonly release: ClientMethod<'releaseClaim'>
    readonly hold: ClientMethod<'holdClaim'>
  }
  readonly secrets: {
    readonly list: ClientMethod<'listSecrets'>
    readonly set: ClientMethod<'setSecret'>
    readonly delete: ClientMethod<'deleteSecret'>
    readonly move: ClientMethod<'moveSecret'>
  }
  readonly repoBindings: {
    readonly list: ClientMethod<'listRepoBindings'>
    readonly create: ClientMethod<'createRepoBinding'>
    readonly readiness: ClientMethod<'getRepositoryReadiness'>
    readonly remove: ClientMethod<'removeRepoBinding'>
    readonly move: ClientMethod<'moveRepoBinding'>
    readonly getTeamSettings: ClientMethod<'getTeamDeliverySettings'>
    readonly updateTeamSettings: ClientMethod<'updateTeamDeliverySettings'>
  }
  readonly changeRequests: {
    readonly list: ClientMethod<'listChangeRequests'>
    readonly create: ClientMethod<'createChangeRequest'>
    readonly get: ClientMethod<'getChangeRequest'>
    readonly update: ClientMethod<'updateChangeRequest'>
    readonly getReadiness: ClientMethod<'getChangeRequestReadiness'>
    readonly refresh: ClientMethod<'refreshChangeRequest'>
    readonly recordReview: ClientMethod<'recordChangeRequestReview'>
    readonly submitReview: ClientMethod<'submitChangeRequestReview'>
    readonly reviewComments: ClientMethod<'listChangeRequestReviewComments'>
    readonly resolveReviewComment: ClientMethod<'resolveChangeRequestReviewComment'>
    readonly redeliverReview: ClientMethod<'redeliverChangeRequestReview'>
    readonly reportPipeline: ClientMethod<'reportPipelineResult'>
    readonly mergeThrough: ClientMethod<'mergeThroughChangeRequest'>
  }
  readonly loops: {
    readonly listPrograms: ClientMethod<'listProgramLoops'>
    readonly show: ClientMethod<'showProgramLoop'>
    readonly setSchedule: ClientMethod<'setLoopSchedule'>
    readonly setWhen: ClientMethod<'setLoopWhenClause'>
    readonly automaticStarts: ClientMethod<'listAutomaticStarts'>
  }
  readonly schedules: { readonly setEnabled: ClientMethod<'setScheduleVersionEnabled'>; readonly listUnbound: ClientMethod<'listUnboundSchedules'> }
  readonly agents: {
    readonly listPrograms: ClientMethod<'listProgramAgents'>
    readonly resolved: ClientMethod<'resolvedAgent'>
    readonly resolve: ClientMethod<'resolveAgent'>
    readonly report: ClientMethod<'reportAgents'>
  }
  readonly proposals: { readonly list: ClientMethod<'listProposals'>; readonly listWorkspace: ClientMethod<'listWorkspaceProposals'>; readonly get: ClientMethod<'getProposal'>; readonly apply: ClientMethod<'applyProposal'>; readonly listMission: ClientMethod<'listMissionProposals'>; readonly proposeMission: ClientMethod<'proposeMission'>; readonly approve: ClientMethod<'approveProposal'>; readonly reject: ClientMethod<'rejectProposal'>; readonly decision: ClientMethod<'getProposalDecision'>; readonly decide: ClientMethod<'decideProposal'>; readonly messages: ClientMethod<'listProposalMessages'>; readonly reply: ClientMethod<'replyOnProposal'> }
  readonly decisions: { readonly list: ClientMethod<'listDecisions'>; readonly get: ClientMethod<'getDecision'>; readonly move: ClientMethod<'moveDecision'> }
  readonly artifacts: { readonly search: ClientMethod<'searchArtifacts'> }
  readonly questions: { readonly rate: ClientMethod<'rateQuestion'> }
  readonly inbox: {
    readonly list: ClientMethod<'listInbox'>
    readonly counts: ClientMethod<'inboxCounts'>
    readonly myTeams: ClientMethod<'showMyTeams'>
    readonly read: ClientMethod<'markInboxRead'>
    readonly unread: ClientMethod<'markInboxUnread'>
    readonly done: ClientMethod<'markInboxDone'>
    readonly undone: ClientMethod<'markInboxUndone'>
    readonly snooze: ClientMethod<'snoozeInbox'>
    readonly unsnooze: ClientMethod<'unsnoozeInbox'>
    readonly unsubscribe: ClientMethod<'unsubscribeFromTasks'>
  }
  readonly decisionInbox: {
    readonly needsYou: ClientMethod<'getDecisionInboxNeedsYou'>
    readonly decision: ClientMethod<'getDecisionInboxDecision'>
    readonly count: ClientMethod<'getDecisionInboxCount'>
    readonly inProgress: ClientMethod<'getDecisionInboxInProgress'>
    readonly closed: ClientMethod<'getDecisionInboxClosed'>
    readonly shipped: ClientMethod<'getDecisionInboxShipped'>
  }
  readonly runs: {
    readonly get: ClientMethod<'getRun'>
    readonly listStepAttempts: ClientMethod<'listStepAttempts'>
    readonly start: ClientMethod<'startRun'>
    readonly preview: ClientMethod<'previewRunStart'>
    readonly show: ClientMethod<'showRun'>
    readonly list: ClientMethod<'listRuns'>
    readonly transcript: ClientMethod<'readTranscript'>
    readonly wait: ClientMethod<'waitRun'>
    readonly answer: ClientMethod<'answerRun'>
    readonly actions: ClientMethod<'listRunActions'>
    readonly children: ClientMethod<'listRunChildren'>
    readonly action: ClientMethod<'takeRunAction'>
    readonly resume: ClientMethod<'resumeRun'>
    readonly recover: ClientMethod<'recoverRun'>
    readonly openTerminal: ClientMethod<'openRunTerminal'>
    readonly ports: ClientMethod<'authorizeRunPorts'>
    readonly converse: {
      readonly open: ClientMethod<'openRunConversation'>
      readonly claim: ClientMethod<'claimRunConversation'>
      readonly renew: ClientMethod<'renewRunConversation'>
      readonly complete: ClientMethod<'completeRunConversation'>
      readonly end: ClientMethod<'endRunConversation'>
    }
    readonly steer: ClientMethod<'steerRun'>
    readonly stop: ClientMethod<'stopRun'>
    readonly close: ClientMethod<'closeRun'>
    readonly intent: ClientMethod<'runIntent'>
    readonly amendIntent: ClientMethod<'amendRunIntent'>
    readonly drift: ClientMethod<'runDrift'>
    readonly dismissDrift: ClientMethod<'dismissRunDrift'>
    readonly files: ClientMethod<'listRunFiles'>
    readonly fileUrls: ClientMethod<'runFileUrls'>
    readonly readFile: ClientMethod<'readRunFile'>
    readonly removeFile: ClientMethod<'removeRunFile'>
    readonly searchFiles: ClientMethod<'searchRunFiles'>
    readonly testFailures: ClientMethod<'listCheckTestFailures'>
  }
  readonly profiles: {
    readonly list: ClientMethod<'listModelProfiles'>
    readonly show: ClientMethod<'showModelProfile'>
    readonly create: ClientMethod<'createModelProfile'>
    readonly update: ClientMethod<'updateModelProfile'>
    readonly delete: ClientMethod<'deleteModelProfile'>
    readonly history: ClientMethod<'modelProfileHistory'>
    readonly restore: ClientMethod<'restoreModelProfile'>
  }
  readonly agentRules: {
    readonly list: ClientMethod<'listAgentRules'>
    readonly show: ClientMethod<'showAgentRule'>
    readonly create: ClientMethod<'createAgentRule'>
    readonly update: ClientMethod<'updateAgentRule'>
    readonly delete: ClientMethod<'deleteAgentRule'>
    readonly history: ClientMethod<'agentRuleHistory'>
    readonly restore: ClientMethod<'restoreAgentRule'>
    readonly reorder: ClientMethod<'reorderAgentRules'>
  }
  readonly runners: {
    readonly list: ClientMethod<'listRunners'>
    readonly summary: ClientMethod<'getRunnerSummary'>
    readonly activity: ClientMethod<'listRunnerActivity'>
    readonly models: ClientMethod<'listRunnerModels'>
    readonly listForeground: ClientMethod<'listForegroundRunners'>
    readonly rescope: ClientMethod<'rescopeRunner'>
    readonly update: ClientMethod<'updateRunner'>
    readonly get: ClientMethod<'getRunner'>
    readonly requestUpdate: ClientMethod<'requestRunnerUpdate'>
    readonly drain: ClientMethod<'drainRunner'>
    readonly remove: ClientMethod<'removeRunner'>
    readonly updateSettings: ClientMethod<'updateRunnerSettings'>
    readonly settingsHistory: ClientMethod<'listRunnerSettingsHistory'>
    readonly setDefaultHarness: ClientMethod<'setRunnerDefaultHarness'>
    readonly addTeamGrant: ClientMethod<'addRunnerTeamGrant'>
    readonly listTeamGrants: ClientMethod<'listRunnerTeamGrants'>
    readonly removeTeamGrant: ClientMethod<'removeRunnerTeamGrant'>
    readonly listEmbedders: ClientMethod<'listRunnerEmbedders'>
    readonly listHarnessHolds: ClientMethod<'listRunnerHarnessHolds'>
    readonly clearHarnessHold: ClientMethod<'clearRunnerHarnessHold'>
    readonly attachWorkspace: ClientMethod<'attachRunnerWorkspace'>
    readonly listWorkspaceAttachments: ClientMethod<'listRunnerWorkspaceAttachments'>
    readonly detachWorkspace: ClientMethod<'detachRunnerWorkspace'>
    readonly listControlCommands: ClientMethod<'listRunnerControlCommands'>
    readonly register: ClientMethod<'registerRunner'>
    readonly flightDeck: ClientMethod<'getRunnerFlightDeck'>
    readonly provisionCredential: ClientMethod<'provisionRunnerCredential'>
    readonly heartbeat: ClientMethod<'heartbeatRunner'>
  }
  readonly runnerReplicas: { readonly list: ClientMethod<'listRunnerReplicas'>; readonly register: ClientMethod<'registerRunnerReplica'>; readonly heartbeat: ClientMethod<'heartbeatRunnerReplica'>; readonly stop: ClientMethod<'stopRunnerReplica'> }
  readonly runnerWorkUnits: {
    readonly claim: ClientMethod<'claimRunnerWorkUnit'>
    readonly heartbeat: ClientMethod<'heartbeatRunnerWorkUnit'>
    readonly complete: ClientMethod<'completeRunnerWorkUnit'>
    readonly release: ClientMethod<'releaseRunnerWorkUnit'>
  }
  readonly tasks: {
    readonly list: ClientMethod<'listTasks'>
    readonly get: ClientMethod<'getTask'>
    readonly getEvidence: ClientMethod<'getTaskEvidence'>
    readonly listStepAttempts: ClientMethod<'listTaskStepAttempts'>
    readonly listQuestions: ClientMethod<'listQuestions'>
    readonly answerQuestion: ClientMethod<'answerQuestion'>
  }
  readonly taskMembers: {
    readonly list: ClientMethod<'listTaskMembers'>
    readonly add: ClientMethod<'addTaskMember'>
    readonly remove: ClientMethod<'removeTaskMember'>
  }
  readonly following: { readonly list: ClientMethod<'listWorkFollows'>; readonly follow: ClientMethod<'followWork'>; readonly unfollow: ClientMethod<'unfollowWork'> }
  readonly findings: { readonly list: ClientMethod<'listFindings'> }
  readonly taskThread: { readonly listEntries: ClientMethod<'listTaskThreadEntries'>; readonly createEntry: ClientMethod<'createTaskThreadEntry'>; readonly answerQuestion: ClientMethod<'answerTaskQuestion'> }
  readonly taskDependencies: { readonly list: ClientMethod<'listTaskDependencies'>; }
  readonly taskLinks: { readonly list: ClientMethod<'listTaskLinks'>; readonly create: ClientMethod<'createTaskLink'>; readonly delete: ClientMethod<'deleteTaskLink'> }
  readonly assets: { readonly createTaskUpload: ClientMethod<'createTaskAssetUpload'>; readonly listForTask: ClientMethod<'listTaskAssets'>; readonly completeTaskUpload: ClientMethod<'completeTaskAssetUpload'>; readonly getTaskDownloadUrl: ClientMethod<'getTaskAssetDownloadUrl'>; readonly deleteTaskAsset: ClientMethod<'deleteTaskAsset'> }
  readonly memories: { readonly list: ClientMethod<'listMemories'>; readonly get: ClientMethod<'getMemory'>; readonly create: ClientMethod<'createMemory'>; readonly propose: ClientMethod<'proposeMemory'>; readonly edit: ClientMethod<'editMemory'>; readonly approve: ClientMethod<'approveMemory'>; readonly reject: ClientMethod<'rejectMemory'>; readonly deprecate: ClientMethod<'deprecateMemory'>; readonly withdraw: ClientMethod<'withdrawMemory'>; readonly move: ClientMethod<'moveMemory'> }
  readonly transcripts: { readonly search: ClientMethod<'searchTranscripts'> }
  readonly similar: {
    readonly find: ClientMethod<'findSimilar'>
    readonly recordClick: ClientMethod<'recordSimilarClick'>
  }
  readonly marketplace: { readonly list: ClientMethod<'listMarketplace'>; readonly add: ClientMethod<'addToMarketplace'> }
  readonly sessions: { readonly create: ClientMethod<'createSession'>; readonly listForTask: ClientMethod<'listSessions'>; readonly recordUpdate: ClientMethod<'recordSessionUpdate'>; readonly listUpdates: ClientMethod<'listSessionUpdates'>; readonly end: ClientMethod<'endSession'> }
  readonly contextPacks: { readonly generate: ClientMethod<'createContextPack'>; readonly getSnapshot: ClientMethod<'getContextPack'>; readonly getLatest: ClientMethod<'getLatestContextPack'>; readonly getRetrievalRef: ClientMethod<'getContextPackRetrievalRef'> }
  readonly feedback: { readonly preview: ClientMethod<'previewFeedback'>; readonly send: ClientMethod<'sendFeedback'>; readonly sendBug: ClientMethod<'sendFeedbackBug'>; readonly list: ClientMethod<'listFeedback'>; readonly draftIdea: ClientMethod<'draftFeedbackIdea'>; readonly prepareBug: ClientMethod<'prepareFeedbackBug'>; readonly confirmQuestion: ClientMethod<'confirmFeedbackQuestion'>; readonly drafts: ClientMethod<'listFeedbackDrafts'>; readonly editDraft: ClientMethod<'editFeedbackDraft'>; readonly discardDraft: ClientMethod<'discardFeedbackDraft'>; readonly get: ClientMethod<'getFeedback'>; readonly resolve: ClientMethod<'resolveFeedback'>; readonly block: ClientMethod<'blockOnFeedback'> }
  readonly choices: { readonly explain: ClientMethod<'explainChoice'> }
}

function assertCompleteNamespaces(node: NamespaceNode): asserts node is NamespaceNode & KitmanSdkNamespaces {
  for (const descriptor of publicOperationDescriptors) {
    let current: NamespaceNode | NamespaceLeaf = node

    for (const segment of descriptor.namespacePath) {
      if (!isNamespaceNode(current)) throw new Error(`SDK namespace is incomplete at ${segment}`)
      const child: NamespaceNode | NamespaceLeaf | undefined = current[segment]

      if (child === undefined) throw new Error(`SDK namespace is missing ${descriptor.namespacePath.join('.')}`)
      current = child
    }

    if (!RuntimeType.isFunction(current))
      throw new Error(`SDK namespace leaf is invalid at ${descriptor.namespacePath.join('.')}`)
  }
}

export function createKitmanSdkNamespaces(client: KitmanClient): KitmanSdkNamespaces {
  const root: NamespaceNode = {}

  for (const descriptor of publicOperationDescriptors) {
    const path = descriptor.namespacePath

    if (path.length < 2) continue
    const leaf = path.at(-1)

    if (leaf === undefined) continue
    let node = root

    for (const segment of path.slice(0, -1)) {
      const child = node[segment]

      if (child === undefined) {
        const nextNode: NamespaceNode = {}
        node[segment] = nextNode
        node = nextNode
        continue
      }

      if (RuntimeType.isFunction(child)) throw new Error(`SDK namespace conflict at ${segment}`)
      node = child
    }

    // Not `client[name as keyof KitmanClient]`: that types the union of every client method, ~0.5 s of each typecheck.
    const method: unknown = Reflect.get(client, descriptor.name)

    if (!RuntimeType.isFunction(method)) throw new Error(`SDK operation ${descriptor.name} has no client method`)
    node[leaf] = method.bind(client)
  }

  assertCompleteNamespaces(root)

  return root
}

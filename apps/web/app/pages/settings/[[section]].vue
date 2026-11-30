<script setup lang="ts">
import type { ChangeRequest, ForgeKind, ReleaseChannel, RepoBindingCreate, TeamDeliverySettings } from "@kitman/core";
import { DefaultReleaseChannel, ForgeLabels, gitlabTokenPageUrl } from "@kitman/core/browser";
import { DefaultHoursPerPriorityLevel } from "@kitman/core/run-queue";
import * as RuntimeType from "@kitman/core/runtime-type";
import { useAtomValue } from "@effect/atom-vue";
import { readValue, readView } from "~/utils/kitman-atoms";
import { teamsAtom } from "~/utils/team-atoms";
import { ownerMoveAtom } from "~/utils/owner-atoms";
import { BrowserRequestError, browserFetchJson } from "~/utils/browser-request";
import {
  isWorkspaceAdmin,
  repoBindingSummary,
  settingsRoleLabel,
} from "~~/shared/types/settings";
import {
  selectedWorkspaceName,
} from "~~/shared/types/selection-labels";
import { directoryReadState } from "~/utils/directory-state";
import { forgeSettingsRows, forgeTokenChoices, forgeTokenErrors, type ForgeTokenDraft } from "~/utils/forge-settings";
import { settingsGroups, settingsSection } from "~/utils/settings-sections";
import { NoDefaultRepository, teamDeliveryEdit, type TeamDeliveryDraft } from "~/utils/team-delivery";
import TeamScopeSelect from "~/components/shell/TeamScopeSelect.vue";

definePageMeta({
  layout: "dashboard",
});

const route = useRoute();

const section = computed(() =>
  settingsSection(RuntimeType.isString(route.params.section) ? route.params.section : undefined),
);

useSeoMeta({
  title: () => `${section.value.label} · Settings`,
});

const sectionPicker = computed({
  get: () => section.value.id,
  set: (id: string) => navigateTo(settingsSection(id).to),
});

const sectionChoices = settingsGroups.map((group) => [
  { type: "label" as const, label: group.label },
  ...group.sections.map((item) => ({ label: item.label, value: item.id })),
]);

const characterKeys = useCharacterKeysSwitch();

const paletteKeys = useKeycapText(["meta", "k"]);

const selectedWorkspaceId = useSelectedWorkspaceId();

const routeTeam = useRouteTeam(selectedWorkspaceId);

const selectedTeamId = routeTeam.teamId;

const teamScopedSections: readonly string[] = ["forges", "secrets", "kits", "boundaries"];

const teamScopedSection = computed(() => teamScopedSections.includes(section.value.id));

const workspaceDirectory = useWorkspaceDirectoryQuery(
  computed(() =>
    selectedWorkspaceId.value ? [selectedWorkspaceId.value] : [],
  ),
);

const authSession = useAuthSessionQuery(selectedWorkspaceId);

const workspaceSettings = useWorkspaceSettingsQuery(selectedWorkspaceId);

const workspaceMembers = useWorkspaceMembersQuery(selectedWorkspaceId);

function memberRoleLabel(role: string) {
  if (role === "owner") return "Owner";

  if (role === "admin") return "Administrator";

  if (role === "member") return "Member";

  return role;
}

const repoBindings = useRepoBindingsQuery(selectedWorkspaceId);

const workspaceTeams = useAtomValue(() => teamsAtom(selectedWorkspaceId.value));

const workspaceTeamList = computed(() => readValue(readView(workspaceTeams.value))?.items ?? []);

const repositoryOwner = (teamId: string | undefined) =>
  teamId === undefined ? "Workspace" : (workspaceTeamList.value.find((team) => team.id === teamId)?.name ?? "A Team");

const repositoryMove = useAtomAction(ownerMoveAtom);

async function moveRepository(repoBindingId: string, team: string | null) {
  if (await repositoryMove.run({ kind: "repository", workspaceId: selectedWorkspaceId.value, id: repoBindingId, team }))
    await repoBindings.refetch();
}

const forgeConnections = useForgeConnectionsQuery(selectedWorkspaceId);

const setup = useWorkspaceSetupQuery(selectedWorkspaceId);


const teamDeliverySettings = useTeamDeliverySettingsQuery(selectedTeamId);

const integrationHealth = useQuery<ChangeRequest[]>({
  queryKey: computed(() => ["kitman", "integration-health", selectedTeamId.value]),
  enabled: useHydratedQueryEnabled(() => selectedTeamId.value.length > 0),
  queryFn: async ({ signal }) => {
    const result = await browserFetchJson<{ items: ChangeRequest[] }>(
      "listIntegrationHealth",
      `${useRuntimeConfig().public.kitmanApiBaseUrl}/v1/teams/${selectedTeamId.value}/change-requests`,
      { credentials: "include", signal },
    );

    return result.items;
  },
  retry: false,
});

const deliveryOperationalHealth = computed(() => {
  const connections = forgeConnections.data.value ?? [];
  const bindings = repoBindings.data.value ?? [];
  const requests = integrationHealth.data.value ?? [];

  const lastObservedAt = requests
    .map((request) => request.lastObservedAt)
    .filter(Boolean)
    .sort()
    .at(-1);

  return {
    connection: connections.length === 0 ? "missing" : connections.every((item) => item.status === "connected") ? "connected" : "degraded",
    credential: connections.some((item) => item.credentialConfigured) ? "configured" : "missing",
    webhook: connections.some((item) => item.webhookActive) ? "active" : "unverified",
    binding: bindings.some((item) => item.status === "active") ? "active" : "missing",
    lastObservedAt,
    quota: "not reported",
    deadLetter: "not reported",
  };
});


const settingsMutations = useSettingsMutations({
  workspaceId: selectedWorkspaceId,
});

const workspaceDirectoryState = computed(() =>
  directoryReadState({
    isPending: workspaceDirectory.isPending.value,
    data: workspaceDirectory.data.value,
    error: workspaceDirectory.error.value,
  }),
);

const activeWorkspaceLabel = computed(() =>
  selectedWorkspaceName(
    selectedWorkspaceId.value,
    workspaceDirectory.data.value ?? [],
    workspaceDirectoryState.value,
  ),
);

const roleLabel = computed(() => settingsRoleLabel(authSession.data.value));

const workspaceAdmin = computed(() => isWorkspaceAdmin(authSession.data.value));

const profileName = computed(() =>
  authSession.data.value?.actorType === "human"
    ? (authSession.data.value.displayName ?? authSession.data.value.userId)
    : (authSession.data.value?.actorId ?? "Signed in"),
);

const currentWorkspace = computed(() =>
  (workspaceDirectory.data.value ?? []).find(
    (workspace) => workspace.id === selectedWorkspaceId.value,
  ),
);

const defaultNotificationPreferences = {
  decisionsRequiringAttention: true,
  workReadyForReview: true,
};

const notificationPreferences = computed(
  () =>
    workspaceSettings.data.value?.notificationPreferences ??
    defaultNotificationPreferences,
);

const releaseChannel = computed(
  () => workspaceSettings.data.value?.releaseChannel ?? DefaultReleaseChannel,
);

const releaseChannelChoices = [
  {
    label: "Stable",
    value: "stable",
    description: "Runners update themselves only to stable releases, and unpinned npm Kits follow npm's latest.",
  },
  {
    label: "Next",
    value: "next",
    description:
      "Runners also update themselves to release candidates this Kitman serves, and unpinned npm Kits follow the newer of npm's next and latest.",
  },
] satisfies { label: string; value: ReleaseChannel; description: string }[];

type SettingsAction =
  | "profile"
  | "workspace"
  | "invite"
  | "connection"
  | "forge"
  | "delivery"
  | "notifications"
  | "releaseChannel";

const activeAction = ref<SettingsAction>();

const actionInvoker = shallowRef<HTMLElement>();

const successMessage = ref("");

const profileDraft = reactive({ name: "" });

const workspaceDraft = reactive({ name: "" });

const releaseChannelDraft = ref<ReleaseChannel>(DefaultReleaseChannel);

const notificationsDraft = reactive({
  decisionsRequiringAttention: true,
  workReadyForReview: true,
});

const inviteDraft = reactive<{ email: string; role: "member" | "admin" }>({ email: "", role: "member" });

const connectionDraft = reactive<{
  provider: RepoBindingCreate["provider"];
  host: string;
  owner: string;
  name: string;
  repositoryUrl: string;
  defaultTargetBranch: string;
  teamId: string;
}>({
  provider: "gitlab",
  host: "gitlab.com",
  owner: "",
  name: "",
  repositoryUrl: "",
  defaultTargetBranch: "main",
  teamId: "workspace",
});

interface ForgeTokenForm {
  provider: ForgeKind | undefined;
  baseUrl: string;
  accessToken: string;
  customCaRef: string;
}

const emptyForgeDraft: ForgeTokenForm = {
  provider: undefined,
  baseUrl: "",
  accessToken: "",
  customCaRef: "",
};

const forgeDraft = reactive({ ...emptyForgeDraft });

/** Field errors show once the person tries to connect, then follow each edit. */
const forgeSubmitted = ref(false);

const forgeErrors = computed(() => (forgeSubmitted.value ? forgeTokenErrors(forgeDraft) : {}));

const forgeAddressExample = computed(
  () => `e.g. ${forgeTokenChoices.find((choice) => choice.value === forgeDraft.provider)?.example ?? "https://codeberg.org"}`,
);

const forgeRows = computed(() =>
  forgeSettingsRows(forgeConnections.data.value ?? [], setup.data.value?.oneClickConnect ?? { github: false, gitlab: false }),
);


const deliveryDraft = reactive<TeamDeliveryDraft>({
  defaultRepoBindingId: NoDefaultRepository,
  standardBranchTemplate: "feature/{taskKey}",
  epicBranchTemplate: "feature/{epicTaskKey}",
  isolatedChildBranchTemplate: "feature/{epicTaskKey}-{taskKey}",
  hoursPerPriorityLevel: DefaultHoursPerPriorityLevel,
  agentsStateScope: false,
});

const profileDirty = computed(
  () => profileDraft.name.trim() !== profileName.value,
);

const workspaceDirty = computed(
  () => workspaceDraft.name.trim() !== (currentWorkspace.value?.name ?? ""),
);

const inviteDirty = computed(
  () => inviteDraft.email.trim().length > 0 || inviteDraft.role !== "member",
);

const connectionDirty = computed(
  () =>
    connectionDraft.owner.trim().length > 0 ||
    connectionDraft.name.trim().length > 0 ||
    connectionDraft.repositoryUrl.trim().length > 0 ||
    connectionDraft.host !== "gitlab.com" ||
    connectionDraft.defaultTargetBranch !== "main",
);

const forgeDirty = computed(() =>
  forgeDraft.provider !== undefined || forgeDraft.baseUrl.length > 0 || forgeDraft.accessToken.length > 0,
);

const notificationsDirty = computed(
  () =>
    notificationsDraft.decisionsRequiringAttention !==
      notificationPreferences.value.decisionsRequiringAttention ||
    notificationsDraft.workReadyForReview !==
      notificationPreferences.value.workReadyForReview,
);


const deliveryOpened = shallowRef<{ teamId: string; settings: TeamDeliverySettings }>();

const deliveryEdit = computed(() =>
  deliveryOpened.value === undefined ? {} : teamDeliveryEdit(deliveryOpened.value.settings, deliveryDraft),
);

const deliveryDirty = computed(() => Object.keys(deliveryEdit.value).length > 0);

const activeActionDirty = computed(() => {
  if (activeAction.value === "profile") return profileDirty.value;

  if (activeAction.value === "workspace") return workspaceDirty.value;

  if (activeAction.value === "invite") return inviteDirty.value;

  if (activeAction.value === "connection") return connectionDirty.value;

  if (activeAction.value === "forge") return forgeDirty.value;

  if (activeAction.value === "notifications") return notificationsDirty.value;

  if (activeAction.value === "releaseChannel") return releaseChannelDraft.value !== releaseChannel.value;


  if (activeAction.value === "delivery") return deliveryDirty.value;

  return false;
});

const activeMutation = computed(() => {
  if (activeAction.value === "profile") return settingsMutations.profile;

  if (activeAction.value === "workspace") return settingsMutations.workspace;

  if (activeAction.value === "invite") return settingsMutations.inviteMember;

  if (activeAction.value === "notifications") return settingsMutations.workspace;

  if (activeAction.value === "releaseChannel") return settingsMutations.workspace;


  if (activeAction.value === "delivery") return settingsMutations.teamDelivery;

  if (activeAction.value === "forge") return settingsMutations.forgeConnect;

  return settingsMutations.connection;
});

const actionTitle = computed(() => {
  if (activeAction.value === "profile") return "Edit profile";

  if (activeAction.value === "workspace") return "Edit workspace";

  if (activeAction.value === "invite") return "Invite member";

  if (activeAction.value === "notifications") return "Edit notifications";

  if (activeAction.value === "releaseChannel") return "Release channel";


  if (activeAction.value === "delivery") return "Edit team delivery";

  if (activeAction.value === "forge") return "Another forge or a self-managed one";

  return "Add repository connection";
});

const actionError = computed(() => activeMutation.value.error.value);

const actionErrorMessage = computed(() => {
  const error = actionError.value;

  if (!error) return "";

  if (error instanceof BrowserRequestError && error.status === 409) {
    return "This record changed while you were editing. Close this dialog, review the latest values, and try again.";
  }

  if (error instanceof BrowserRequestError && error.status === 403) {
    return "Your current workspace role does not allow this change.";
  }

  return "The change could not be saved. Your input is still here; check the connection and try again.";
});

const profileValid = computed(() => profileDraft.name.trim().length > 0);

const workspaceValid = computed(() => workspaceDraft.name.trim().length > 0);

const inviteValid = computed(() => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(inviteDraft.email.trim()));

const connectionValid = computed(
  () =>
    connectionDraft.host.trim().length > 0 &&
    connectionDraft.owner.trim().length > 0 &&
    connectionDraft.name.trim().length > 0 &&
    connectionDraft.defaultTargetBranch.trim().length > 0,
);

const saveBlocker = computed(() => {
  if (!activeActionDirty.value) return "Make a change before saving.";

  if (activeAction.value === "profile" && !profileValid.value) return "Enter a display name first.";

  if (activeAction.value === "workspace" && !workspaceValid.value) return "Enter a workspace name first.";

  if (activeAction.value === "invite" && !inviteValid.value) return "Enter a valid email address first.";

  if (activeAction.value === "connection" && !connectionValid.value)
    return "Fill in the host, owner or group, repository name and default branch first.";

  return undefined;
});

const gitlabTokenPage = computed(() => {
  const host = URL.parse(forgeDraft.baseUrl.trim())?.hostname;

  if (forgeDraft.provider !== "gitlab" || !host) return undefined;

  try {
    return gitlabTokenPageUrl(host);
  } catch {
    return undefined;
  }
});

const forgeFields: readonly (keyof ForgeTokenDraft)[] = ["provider", "baseUrl", "accessToken"];

function openAction(action: SettingsAction, event: MouseEvent) {
  actionInvoker.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined;
  successMessage.value = "";
  settingsMutations.profile.reset();
  settingsMutations.workspace.reset();
  settingsMutations.inviteMember.reset();
  settingsMutations.connection.reset();
  settingsMutations.forgeConnect.reset();
  settingsMutations.teamDelivery.reset();

  if (action === "profile") profileDraft.name = profileName.value;

  if (action === "workspace") {
    workspaceDraft.name = currentWorkspace.value?.name ?? "";
  }

  if (action === "notifications") {
    Object.assign(notificationsDraft, notificationPreferences.value);
  }

  if (action === "releaseChannel") releaseChannelDraft.value = releaseChannel.value;

  if (action === "invite") {
    inviteDraft.email = "";
    inviteDraft.role = "member";
  }

  if (action === "connection") {
    Object.assign(connectionDraft, {
      provider: "gitlab",
      host: "gitlab.com",
      owner: "",
      name: "",
      repositoryUrl: "",
      defaultTargetBranch: "main",
      teamId: "workspace",
    });
  }

  if (action === "forge") {
    Object.assign(forgeDraft, emptyForgeDraft);
    forgeSubmitted.value = false;
  }


  if (action === "delivery") {
    const settings = teamDeliverySettings.data.value;

    if (settings === undefined) return;

    deliveryOpened.value = { teamId: selectedTeamId.value, settings };
    Object.assign(deliveryDraft, {
      defaultRepoBindingId: settings.defaultRepoBindingId ?? NoDefaultRepository,
      standardBranchTemplate: settings.standardBranchTemplate,
      epicBranchTemplate: settings.epicBranchTemplate,
      isolatedChildBranchTemplate: settings.isolatedChildBranchTemplate,
      hoursPerPriorityLevel: settings.hoursPerPriorityLevel,
      agentsStateScope: settings.agentsStateScope,
    });
  }

  activeAction.value = action;
}

function requestCloseAction() {
  if (
    activeActionDirty.value &&
    !window.confirm("Discard unsaved settings changes?")
  )
    return;
  activeAction.value = undefined;
}

function restoreActionFocus() {
  nextTick(() => actionInvoker.value?.focus());
}

async function submitAction() {
  try {
    if (activeAction.value === "profile" && profileValid.value) {
      await settingsMutations.profile.mutateAsync({ name: profileDraft.name.trim() });
      successMessage.value = "Profile updated.";
    } else if (activeAction.value === "workspace" && workspaceValid.value) {
      await settingsMutations.workspace.mutateAsync({
        name: workspaceDraft.name.trim(),
      });
      successMessage.value = "Workspace details updated.";
    } else if (activeAction.value === "invite" && inviteValid.value) {
      await settingsMutations.inviteMember.mutateAsync({
        email: inviteDraft.email.trim(),
        role: inviteDraft.role,
      });
      successMessage.value = `Invitation sent to ${inviteDraft.email.trim()}.`;
    } else if (activeAction.value === "connection" && connectionValid.value) {
      await settingsMutations.connection.mutateAsync({
        provider: connectionDraft.provider,
        host: connectionDraft.host.trim(),
        owner: connectionDraft.owner.trim(),
        name: connectionDraft.name.trim(),
        repositoryUrl: connectionDraft.repositoryUrl.trim() || undefined,
        defaultTargetBranch: connectionDraft.defaultTargetBranch.trim(),
        credentialRefs: [{ kind: "none" }],
        ...(connectionDraft.teamId !== "workspace" ? { teamId: connectionDraft.teamId } : undefined),
      });
      successMessage.value = "Repository connection added.";
    } else if (activeAction.value === "forge") {
      forgeSubmitted.value = true;
      const invalid = forgeFields.find((field) => forgeTokenErrors(forgeDraft)[field] !== undefined);
      const provider = forgeDraft.provider;

      if (invalid !== undefined || provider === undefined) {
        nextTick(() => document.getElementById(`forge-${invalid ?? "provider"}`)?.focus());

        return;
      }

      const customCaRef = forgeDraft.customCaRef.trim();
      await settingsMutations.forgeConnect.mutateAsync({
        provider,
        baseUrl: forgeDraft.baseUrl.trim(),
        accessToken: forgeDraft.accessToken.trim(),
        ...(customCaRef ? { tls: { customCaRef } } : undefined),
      });
      successMessage.value = `${ForgeLabels[provider]} connected.`;
    } else if (activeAction.value === "notifications") {
      await settingsMutations.workspace.mutateAsync({
        notificationPreferences: { ...notificationsDraft },
      });
      successMessage.value = "Notification preferences updated.";
    } else if (activeAction.value === "releaseChannel") {
      await settingsMutations.workspace.mutateAsync({ releaseChannel: releaseChannelDraft.value });
      successMessage.value = `Release channel set to ${releaseChannelDraft.value}.`;
    } else if (activeAction.value === "delivery" && deliveryOpened.value) {
      const { teamId, settings } = deliveryOpened.value;
      await settingsMutations.teamDelivery.mutateAsync({
        teamId,
        update: { ...deliveryEdit.value, expectedRevision: settings.revision },
      });
      successMessage.value = "Team delivery settings updated.";
    } else {
      return;
    }

    activeAction.value = undefined;
  } catch {
    // The mutation owns the rendered recovery state and preserves the draft for retry.
  }
}
</script>

<template>
  <div class="contents">
    <UDashboardPanel id="settings-workspace">
    <template #body>
      <div class="kitman-page kitman-control-page kitman-settings-page">
        <div class="kitman-settings-layout">
          <nav class="kitman-settings-nav" aria-label="Settings">
            <div v-for="group in settingsGroups" :key="group.label" class="kitman-settings-nav-group">
              <p :id="`settings-nav-${group.label}`">{{ group.label }}</p>
              <ul :aria-labelledby="`settings-nav-${group.label}`">
                <li v-for="item in group.sections" :key="item.id">
                  <NuxtLink
                    :to="item.to"
                    :class="{ 'is-active': item.id === section.id }"
                    :aria-current="item.id === section.id ? 'page' : undefined"
                  >
                    <UIcon :name="item.icon" class="size-4" aria-hidden="true" />
                    {{ item.label }}
                  </NuxtLink>
                </li>
              </ul>
            </div>
          </nav>

          <main class="kitman-settings-content" aria-labelledby="settings-heading">
            <UFormField label="Settings section" name="settings-section" class="kitman-settings-picker">
              <USelect v-model="sectionPicker" :items="sectionChoices" class="w-full" />
            </UFormField>

            <header class="kitman-page-heading">
              <div>
                <h1 id="settings-heading">{{ section.label }}</h1>
              </div>
              <div class="kitman-page-actions">
                <TeamScopeSelect
                  v-if="teamScopedSection && selectedWorkspaceId"
                  :teams="routeTeam.teams.value"
                  :team-key="routeTeam.team.value?.key"
                  :pending="routeTeam.pending.value"
                  workspace-label="Workspace only"
                  @choose="routeTeam.choose"
                />
              </div>
            </header>

            <UAlert
              v-if="successMessage"
              color="success"
              variant="soft"
              icon="i-lucide-circle-check"
              title="Settings saved"
              :description="successMessage"
              close
              @update:open="successMessage = ''"
            />

            <template v-if="section.id === 'profile'">
              <section id="profile" class="kitman-settings-section" aria-labelledby="profile-settings-heading">
                <div class="kitman-settings-section-heading">
                  <div>
                    <h2 id="profile-settings-heading">{{ profileName }}</h2>
                  </div>
                  <UButton
                    v-if="authSession.data.value?.actorType === 'human'"
                    label="Edit profile"
                    icon="i-lucide-pencil"
                    color="neutral"
                    variant="outline"
                    @click="openAction('profile', $event)"
                  />
                  <span v-else class="kitman-settings-explanation">
                    Agent identities cannot edit human profile data.
                  </span>
                </div>
              </section>
            </template>
            <template v-if="section.id === 'notifications'">
              <section id="notifications" class="kitman-settings-section" aria-labelledby="settings-heading">
                <div class="kitman-settings-section-heading">
                  <div>
                    <p>Consequential work stays visible without turning routine progress into noise.</p>
                  </div>
                  <UButton
                    v-if="workspaceAdmin"
                    label="Edit notifications"
                    icon="i-lucide-bell-ring"
                    color="neutral"
                    variant="outline"
                    :loading="workspaceSettings.isPending.value"
                    :disabled="workspaceSettings.isPending.value || workspaceSettings.isError.value"
                    :title="workspaceSettings.isError.value ? 'The Workspace settings did not load' : workspaceSettings.isPending.value ? 'Loading the Workspace settings' : undefined"
                    @click="openAction('notifications', $event)"
                  />
                  <span v-else class="kitman-settings-explanation">
                    Only admins can change notification policy.
                  </span>
                </div>
                <dl class="kitman-settings-rows kitman-settings-rows-detail">
                  <div>
                    <dt><strong>Decisions that need you</strong><span>In your <NuxtLink to="/inbox" class="underline">Inbox</NuxtLink>; past ones are in the <NuxtLink to="/settings/audit" class="underline">Audit log</NuxtLink>.</span></dt>
                    <dd><UBadge :color="notificationPreferences.decisionsRequiringAttention ? 'primary' : 'neutral'" variant="subtle" :label="notificationPreferences.decisionsRequiringAttention ? 'in app' : 'off'" /></dd>
                  </div>
                  <div>
                    <dt><strong>Work ready for review</strong><span>Visible with its task and evidence.</span></dt>
                    <dd><UBadge :color="notificationPreferences.workReadyForReview ? 'primary' : 'neutral'" variant="subtle" :label="notificationPreferences.workReadyForReview ? 'in app' : 'off'" /></dd>
                  </div>
                  <div>
                    <dt><strong>Email and chat</strong><span>Unavailable because this workspace has no delivery channel configured. Push notifications are set per device below.</span></dt>
                    <dd><UBadge color="neutral" variant="subtle" label="unavailable" /></dd>
                  </div>
                </dl>
                <UAlert
                  v-if="workspaceSettings.isError.value"
                  color="error"
                  variant="subtle"
                  title="Notification preferences are unavailable"
                  description="Reload the workspace preferences before making changes."
                >
                  <template #actions>
                    <UButton label="Retry" color="error" variant="soft" size="sm" @click="workspaceSettings.refetch()" />
                  </template>
                </UAlert>
              </section>
              <SettingsPushNotifications v-if="authSession.data.value?.actorType === 'human'" />
            </template>
            <template v-if="section.id === 'preferences'">
              <section class="kitman-settings-section" aria-labelledby="settings-heading">
                <USwitch
                  v-model="characterKeys"
                  label="Single-key shortcuts"
                  :description="`Off, only ${paletteKeys} and Esc work from the keyboard, so letters and ? never trigger anything by accident.`"
                />
              </section>
            </template>
            <template v-if="section.id === 'harness-sync'">
              <SettingsHarnessSync />
            </template>
            <template v-if="section.id === 'general'">
              <section id="workspace" class="kitman-settings-section" aria-labelledby="workspace-settings-heading">
                <div class="kitman-settings-section-heading">
                  <div>
                    <h2 id="workspace-settings-heading">{{ activeWorkspaceLabel }}</h2>
                  </div>
                  <UButton
                    v-if="workspaceAdmin"
                    label="Edit workspace"
                    icon="i-lucide-pencil"
                    color="neutral"
                    variant="outline"
                    @click="openAction('workspace', $event)"
                  />
                  <span v-if="!workspaceAdmin" class="kitman-settings-explanation">
                    Only admins can change workspace details.
                  </span>
                </div>
                <dl class="kitman-settings-rows">
                  <div><dt>Workspace</dt><dd>{{ currentWorkspace?.name ?? "Unavailable" }}</dd></div>
                  <div><dt>Your access</dt><dd>{{ roleLabel }}</dd></div>
                </dl>
              </section>
              <section id="release-channel" class="kitman-settings-section" aria-labelledby="release-channel-heading">
                <div class="kitman-settings-section-heading">
                  <div>
                    <h2 id="release-channel-heading">Release channel</h2>
                    <p>The releases this Workspace's Runners update themselves to, and its unpinned npm Kits follow. A pinned Kit stays on its version, and going back to stable downgrades nothing.</p>
                  </div>
                  <UButton
                    v-if="workspaceAdmin"
                    label="Change channel"
                    icon="i-lucide-git-branch"
                    color="neutral"
                    variant="outline"
                    :loading="workspaceSettings.isPending.value"
                    :disabled="workspaceSettings.isPending.value || workspaceSettings.isError.value"
                    :title="workspaceSettings.isError.value ? 'The Workspace settings did not load' : workspaceSettings.isPending.value ? 'Loading the Workspace settings' : undefined"
                    @click="openAction('releaseChannel', $event)"
                  />
                  <span v-else class="kitman-settings-explanation">
                    Only admins can change the release channel.
                  </span>
                </div>
                <dl class="kitman-settings-rows kitman-settings-rows-detail">
                  <div>
                    <dt><strong>Follows</strong><span>{{ releaseChannelChoices.find((choice) => choice.value === releaseChannel)?.description }}</span></dt>
                    <dd><UBadge :color="releaseChannel === 'next' ? 'warning' : 'neutral'" variant="subtle" :label="releaseChannel" /></dd>
                  </div>
                </dl>
              </section>
            </template>
            <template v-if="section.id === 'members'">
              <section id="people" class="kitman-settings-section" aria-labelledby="people-settings-heading">
                <div class="kitman-settings-section-heading">
                  <div>
                    <h2 id="people-settings-heading">Workspace membership</h2>
                  </div>
                  <UButton
                    v-if="workspaceAdmin"
                    label="Invite member"
                    icon="i-lucide-user-plus"
                    @click="openAction('invite', $event)"
                  />
                  <span v-else class="kitman-settings-explanation">
                    Only admins can invite people.
                  </span>
                </div>
                <div v-if="workspaceMembers.isPending.value" class="space-y-3" aria-label="Loading members">
                  <USkeleton v-for="item in 3" :key="item" class="h-12 w-full" />
                </div>
                <UAlert
                  v-else-if="workspaceMembers.isError.value"
                  color="error"
                  variant="soft"
                  title="Members unavailable"
                  description="The list could not be loaded. Retry after checking the API connection."
                  role="alert"
                >
                  <template #actions>
                    <UButton label="Retry" color="error" variant="soft" size="sm" @click="workspaceMembers.refetch()" />
                  </template>
                </UAlert>
                <div v-else-if="(workspaceMembers.data.value ?? []).length === 0" class="kitman-settings-empty">
                  <UIcon name="i-lucide-users" aria-hidden="true" />
                  <div><strong>No members yet</strong><p>Invite people to work in this Workspace.</p></div>
                </div>
                <ul v-else class="kitman-settings-list">
                  <li v-for="member in workspaceMembers.data.value" :key="member.id">
                    <div>
                      <strong>{{ member.user.name }}</strong>
                      <span>{{ member.user.email }} · {{ memberRoleLabel(member.role) }}</span>
                    </div>
                  </li>
                </ul>
              </section>
            </template>
            <template v-if="section.id === 'teams'">
              <section class="kitman-settings-section" aria-labelledby="settings-heading">
                <div class="kitman-settings-section-heading">
                  <div>
                    <p>Each Team has its own key, workflow and triage.</p>
                  </div>
                </div>
                <ClientOnly v-if="selectedWorkspaceId">
                  <SettingsTeams :workspace-id="selectedWorkspaceId" />
                </ClientOnly>
              </section>
            </template>
            <template v-if="section.id === 'task-types'">
              <section id="labels" class="kitman-settings-section" aria-labelledby="labels-heading">
                <div class="kitman-settings-section-heading">
                  <div>
                    <h2 id="labels-heading">Labels</h2>
                    <p>Labels sort Tasks across every Team in the Workspace. Deleting one takes it off its Tasks.</p>
                  </div>
                </div>
                <SettingsLabels v-if="selectedWorkspaceId" :workspace-id="selectedWorkspaceId" />
              </section>
              <section id="task-types" class="kitman-settings-section" aria-labelledby="task-types-heading">
                <div class="kitman-settings-section-heading">
                  <div>
                    <h2 id="task-types-heading">Task Types</h2>
                    <p>
                      A Task's Type gives it an Outcome and decides which Loop "Start run" starts. Removing a Type moves its
                      Tasks to the one you choose.
                    </p>
                  </div>
                </div>
                <SettingsTaskTypes v-if="selectedWorkspaceId" :workspace-id="selectedWorkspaceId" />
              </section>
              <section id="task-templates" class="kitman-settings-section" aria-labelledby="task-templates-heading">
                <div class="kitman-settings-section-heading">
                  <div>
                    <h2 id="task-templates-heading">Task templates</h2>
                    <p>New task offers these. A template for one Team is offered only there.</p>
                  </div>
                </div>
                <SettingsTaskTemplates v-if="selectedWorkspaceId" :workspace-id="selectedWorkspaceId" />
              </section>
            </template>
            <template v-if="section.id === 'forges'">
              <CommonMainActionGroup>
                <section id="connections" class="kitman-settings-section" aria-labelledby="settings-heading">
                  <div class="kitman-settings-section-heading">
                    <div />
                    <UButton
                      v-if="workspaceAdmin"
                      label="Bind repository"
                      icon="i-lucide-git-branch-plus"
                      color="neutral"
                      variant="outline"
                      @click="openAction('connection', $event)"
                    />
                    <UButton
                      v-if="workspaceAdmin && teamDeliverySettings.data.value"
                      label="Edit delivery"
                      icon="i-lucide-git-pull-request"
                      color="neutral"
                      variant="outline"
                      @click="openAction('delivery', $event)"
                    />
                    <span v-if="!workspaceAdmin" class="kitman-settings-explanation">
                      Only admins can add connections.
                    </span>
                  </div>
                  <div v-if="forgeConnections.isPending.value" class="space-y-3" aria-label="Loading forge connections">
                    <USkeleton class="h-16 w-full" />
                  </div>
                  <UAlert
                    v-else-if="forgeConnections.isError.value"
                    color="error"
                    variant="soft"
                    title="Forge connections unavailable"
                    description="Credential and capability state failed closed because it could not be loaded."
                  />
                  <ul v-else class="kitman-settings-list" aria-label="Forges">
                    <li v-for="row in forgeRows" :key="row.id" class="flex-wrap">
                      <div class="min-w-64 flex-1">
                        <strong>{{ row.title }}</strong>
                        <span>{{ row.detail }}</span>
                        <span v-if="row.capabilities?.available">Can: {{ row.capabilities.available }}.</span>
                        <span v-if="row.capabilities?.unavailable">Unavailable: {{ row.capabilities.unavailable }}.</span>
                        <span v-if="row.note">{{ row.note }}</span>
                        <span v-if="row.connection?.status === 'degraded' && row.connection.healthMessage">{{ row.connection.healthMessage }}</span>
                        <span v-if="row.connection && settingsMutations.forgeTest.isError.value && settingsMutations.forgeTest.variables.value === row.connection.id" role="alert" class="text-error">{{ settingsMutations.forgeTest.error.value?.message }}</span>
                        <span v-if="row.connection && settingsMutations.forgeDisconnect.isError.value && settingsMutations.forgeDisconnect.variables.value === row.connection.id" role="alert" class="text-error">Not disconnected. {{ settingsMutations.forgeDisconnect.error.value?.message }}</span>
                      </div>
                      <div v-if="row.connection" class="flex items-center gap-2">
                        <UBadge :color="row.status?.color" variant="subtle" :label="row.status?.label" />
                        <UButton v-if="workspaceAdmin && row.connection.status !== 'disconnected'" label="Test" size="xs" color="neutral" variant="outline" :loading="settingsMutations.forgeTest.isPending.value && settingsMutations.forgeTest.variables.value === row.connection.id" @click="settingsMutations.forgeTest.mutate(row.connection.id)" />
                        <CommonConfirmAction v-if="workspaceAdmin && row.connection.status !== 'disconnected'" label="Disconnect" :confirm-label="`Disconnect ${row.title}, deleting its credentials`" variant="soft" :loading="settingsMutations.forgeDisconnect.isPending.value && settingsMutations.forgeDisconnect.variables.value === row.connection.id" @confirm="settingsMutations.forgeDisconnect.mutate(row.connection.id)" />
                        <UButton v-if="workspaceAdmin && row.connection.status === 'disconnected' && row.connection.authKind === 'access_token'" label="Reconnect" size="xs" color="neutral" variant="outline" @click="openAction('forge', $event)" />
                        <ConnectGitlab v-if="workspaceAdmin && row.connection.authKind === 'gitlab_oauth' && row.connection.status === 'degraded'" label="Reconnect GitLab" />
                      </div>
                      <div v-else-if="workspaceAdmin" class="flex items-center gap-2">
                        <ConnectGithub v-if="row.action === 'github'" />
                        <ConnectGitlab v-else-if="row.action === 'gitlab'" />
                        <UButton v-else label="Connect" size="xs" variant="soft" icon="i-lucide-plug-zap" @click="openAction('forge', $event)" />
                      </div>
                    </li>
                  </ul>
                  <p class="kitman-settings-note">
                    Kitman reaches every forge through the open-source <code>forges</code> library. A forge that can't do something, such as merging, shows it as unavailable instead of failing later.
                  </p>
                  <section v-if="(forgeConnections.data.value ?? []).some(connection => connection.status === 'connected')" class="mt-4" aria-labelledby="choose-repositories-heading">
                    <h3 id="choose-repositories-heading" class="text-sm font-semibold">Choose repositories</h3>
                    <ChooseRepositories v-if="workspaceAdmin" />
                  </section>
                  <details class="kitman-form-more mt-6">
                  <summary>Integration health</summary>
                  <dl class="kitman-settings-rows kitman-settings-rows-detail mt-3" aria-label="Delivery operational health">
                    <div><dt>Connection</dt><dd>{{ deliveryOperationalHealth.connection }}</dd></div>
                    <div><dt>Credential</dt><dd>{{ deliveryOperationalHealth.credential }}</dd></div>
                    <div><dt>Webhook</dt><dd>{{ deliveryOperationalHealth.webhook }}</dd></div>
                    <div><dt>Repository binding</dt><dd>{{ deliveryOperationalHealth.binding }}</dd></div>
                    <div><dt>Provider freshness</dt><dd><template v-if="deliveryOperationalHealth.lastObservedAt">last observed <CommonTimestamp :at="deliveryOperationalHealth.lastObservedAt" /></template><template v-else>no provider observation</template></dd></div>
                    <div><dt>Provider quota</dt><dd>{{ deliveryOperationalHealth.quota }}</dd></div>
                    <div><dt>Dead-letter state</dt><dd>{{ deliveryOperationalHealth.deadLetter }}</dd></div>
                  </dl>
                  </details>
                  <UAlert
                    v-if="integrationHealth.isError.value"
                    color="error"
                    variant="soft"
                    title="Integration health unavailable"
                    description="ChangeRequest state could not be loaded."
                  />
                  <ul v-else-if="(integrationHealth.data.value ?? []).length" class="kitman-settings-list mt-3">
                    <li v-for="changeRequest in integrationHealth.data.value" :key="changeRequest.id">
                      <div>
                        <strong>{{ changeRequest.provider }} #{{ changeRequest.externalId }} · {{ changeRequest.title }}</strong>
                        <span>{{ changeRequest.owner }}/{{ changeRequest.repositoryName }} · {{ changeRequest.taskIds.length ? `Tasks ${changeRequest.taskIds.join(', ')}` : 'No Task' }}</span>
                      </div>
                      <UBadge color="neutral" variant="subtle" :label="changeRequest.status" />
                    </li>
                  </ul>
                  <UAlert v-else color="neutral" variant="subtle" title="No ChangeRequest health records" description="Provider activity will appear here after a known pull or merge request is attached." />
                  <h3 class="mt-6 text-sm font-semibold">Repositories</h3>
                  <div v-if="repoBindings.isPending.value" class="space-y-3" aria-label="Loading repository connections">
                    <USkeleton v-for="item in 2" :key="item" class="h-16 w-full" />
                  </div>
                  <UAlert
                    v-else-if="repoBindings.isError.value"
                    color="error"
                    variant="soft"
                    title="Repository connections unavailable"
                    description="The list could not be loaded. Retry after checking the API connection."
                  />
                  <div v-else-if="(repoBindings.data.value ?? []).length === 0" class="kitman-settings-empty">
                    <UIcon name="i-lucide-git-branch" aria-hidden="true" />
                    <div><strong>No connections yet</strong><p>Add a repository when the Workspace or a Team needs source access.</p></div>
                  </div>
                  <ul v-else class="kitman-settings-list">
                    <li v-for="binding in repoBindings.data.value" :key="binding.id">
                      <div>
                        <strong>{{ repoBindingSummary(binding).title }}</strong>
                        <span>{{ repositoryOwner(binding.teamId) }} · {{ repoBindingSummary(binding).branch }} · {{ binding.provider }}</span>
                        <span>{{ repoBindingSummary(binding).credentialSummary }}</span>
                        <span v-if="binding.webhook?.status === 'missing'" class="text-warning">Webhook missing: {{ binding.webhook.message ?? 'Kitman could not create it' }}</span>
                        <span v-else-if="binding.webhook?.status === 'unavailable'">{{ binding.webhook.message }}</span>
                      </div>
                      <OwnerSelect
                        :workspace-id="selectedWorkspaceId"
                        :owner="binding.teamId"
                        :label="`Owner of ${repoBindingSummary(binding).title}`"
                        :disabled="repositoryMove.pending.value"
                        @move="(team) => moveRepository(binding.id, team)"
                      />
                      <UBadge :color="repoBindingSummary(binding).statusTone" variant="subtle" :label="binding.status" />
                    </li>
                  </ul>
                  <UAlert
                    v-if="repositoryMove.failure.value"
                    class="mt-3"
                    color="error"
                    variant="soft"
                    title="The repository was not moved"
                    :description="repositoryMove.failure.value"
                    role="alert"
                  />
                  <dl v-if="teamDeliverySettings.data.value" class="kitman-settings-rows kitman-settings-rows-detail">
                    <div><dt>Default repository</dt><dd>{{ teamDeliverySettings.data.value.defaultRepoBindingId ?? "Explicit override required" }}</dd></div>
                    <div><dt>Task branch</dt><dd>{{ teamDeliverySettings.data.value.standardBranchTemplate }}</dd></div>
                    <div><dt>Epic branch</dt><dd>{{ teamDeliverySettings.data.value.epicBranchTemplate }}</dd></div>
                    <div><dt>Isolated child</dt><dd>{{ teamDeliverySettings.data.value.isolatedChildBranchTemplate }}</dd></div>
                    <div><dt>Queued work gains a priority level</dt><dd>Every {{ teamDeliverySettings.data.value.hoursPerPriorityLevel }} h it waits</dd></div>
                    <div><dt>Agents must state a Task's scope</dt><dd>{{ teamDeliverySettings.data.value.agentsStateScope ? "On" : "Off" }}</dd></div>
                  </dl>
                </section>
              </CommonMainActionGroup>
            </template>
            <template v-if="section.id === 'connections'">
              <section class="kitman-settings-section" aria-labelledby="settings-heading">
                <UEmpty
                  class="kitman-settings-empty-state"
                  icon="i-lucide-plug"
                  title="No connections yet"
                  description="Chat, issue trackers and other services connect through Kits. Add one from the Marketplace and it shows here."
                  :actions="[{ label: 'Open the Marketplace', to: '/marketplace', icon: 'i-lucide-store', color: 'neutral', variant: 'outline' }]"
                />
              </section>
            </template>
            <template v-if="section.id === 'secrets'">
              <section id="secrets" class="kitman-settings-section" aria-labelledby="settings-heading">
                <div class="kitman-settings-section-heading">
                  <div>
                    <p>Values Loops read, kept encrypted. Kitman never shows a value again; set a new one to replace it.</p>
                  </div>
                </div>
                <template v-if="selectedWorkspaceId">
                  <SettingsSecrets :workspace-id="selectedWorkspaceId" title="Workspace" :can-change="workspaceAdmin" />
                  <SettingsSecrets
                    v-if="selectedTeamId"
                    :workspace-id="selectedWorkspaceId"
                    :team-id="selectedTeamId"
                    title="This Team"
                    :can-change="true"
                  />
                </template>
              </section>
            </template>
            <template v-if="section.id === 'claims'">
              <section id="claims" class="kitman-settings-section" aria-labelledby="settings-heading">
                <div class="kitman-settings-section-heading">
                  <div>
                    <p>
                      Shared resources, such as a deploy target, that a Run holds until its Step or the Run ends. A Run
                      whose program died keeps its claims until the next Run takes them over or you let them go. A
                      person can hold one by hand too, as a branch's merge turn on Delivery and releases.
                    </p>
                  </div>
                </div>
                <SettingsClaims v-if="selectedWorkspaceId" :workspace-id="selectedWorkspaceId" />
              </section>
            </template>
            <template v-if="section.id === 'storage'">
              <section id="storage" class="kitman-settings-section" aria-labelledby="settings-heading">
                <div class="kitman-settings-section-heading">
                  <div>
                    <p>What the Workspace keeps against its quota, how long it keeps Run files, and the limits.</p>
                  </div>
                </div>
                <SettingsStorage
                  v-if="selectedWorkspaceId"
                  :workspace-id="selectedWorkspaceId"
                  :workspace-name="activeWorkspaceLabel"
                  :can-change="workspaceAdmin"
                />
              </section>
            </template>
            <template v-if="section.id === 'kits'">
              <section id="kits" class="kitman-settings-section" aria-labelledby="kits-heading">
                <div class="kitman-settings-section-heading">
                  <div>
                    <h2 id="kits-heading">Kits</h2>
                    <p>What the Marketplace added here, and what each layer deployed: its Kits' versions, the records they own, and edits made since.</p>
                  </div>
                </div>
                <SettingsKits v-if="selectedWorkspaceId && !routeTeam.pending.value" :workspace-id="selectedWorkspaceId" :team-id="selectedTeamId" />
              </section>
              <section id="deploy-bindings" class="kitman-settings-section" aria-labelledby="deploy-bindings-heading">
                <div class="kitman-settings-section-heading">
                  <div>
                    <h2 id="deploy-bindings-heading">Deploy Bindings</h2>
                    <p>A repository branch whose CI deploys a Kit with the job's ID token, acting for the owner or admin who bound it.</p>
                  </div>
                </div>
                <SettingsDeployBindings
                  v-if="selectedWorkspaceId && !routeTeam.pending.value"
                  :workspace-id="selectedWorkspaceId"
                  :team-id="selectedTeamId"
                  :repo-bindings="repoBindings.data.value"
                  :repo-bindings-failed="repoBindings.isError.value"
                  :can-change="workspaceAdmin"
                />
              </section>
            </template>
            <template v-if="section.id === 'boundaries'">
              <SettingsApprovedVerifications :workspace-id="selectedWorkspaceId" :repo-bindings="repoBindings.data.value ?? []" />
              <SettingsStandingConstraints :workspace-id="selectedWorkspaceId" :repo-bindings="repoBindings.data.value ?? []" />
              <SettingsNetworkHosts
                v-if="selectedWorkspaceId && !routeTeam.pending.value"
                :workspace-id="selectedWorkspaceId"
                :team-id="selectedTeamId"
                :repo-bindings="repoBindings.data.value ?? []"
                :workspace-admin="workspaceAdmin"
              />
            </template>
            <template v-if="section.id === 'releases'">
              <SettingsDeliveryTargets
                v-if="selectedWorkspaceId && !routeTeam.pending.value"
                :workspace-id="selectedWorkspaceId"
                :team-id="selectedTeamId"
                :workspace-admin="workspaceAdmin"
              />
              <SettingsReleaseTriggers
                v-if="selectedWorkspaceId && !routeTeam.pending.value"
                :workspace-id="selectedWorkspaceId"
                :team-id="selectedTeamId"
                :workspace-admin="workspaceAdmin"
              />
              <section
                v-if="selectedWorkspaceId && selectedTeamId && !routeTeam.pending.value"
                class="kitman-settings-section"
                aria-labelledby="input-defaults-heading"
              >
                <div class="kitman-settings-section-heading">
                  <div>
                    <h2 id="input-defaults-heading">Input Defaults</h2>
                    <p>
                      Values this Team's Runs of a Loop take, for every Run or only those one When Clause starts, and the
                      When Clauses this Team turns off. A Run's own Input and its Project's defaults win; a field left
                      empty inherits the Workspace's, then the Kit's.
                    </p>
                  </div>
                </div>
                <LoopsInputDefaultsSection :key="selectedTeamId" :workspace-id="selectedWorkspaceId" :team-id="selectedTeamId" :can-change="true" />
              </section>
              <SettingsProjectTargetBranches v-if="selectedWorkspaceId" :workspace-id="selectedWorkspaceId" />
              <SettingsDeployTargets
                v-if="selectedWorkspaceId"
                :workspace-id="selectedWorkspaceId"
                :repo-bindings="repoBindings.data.value ?? []"
              />
              <SettingsMergeTurns
                v-if="selectedWorkspaceId"
                :workspace-id="selectedWorkspaceId"
                :repo-bindings="repoBindings.data.value ?? []"
              />
            </template>
            <template v-if="section.id === 'transcripts'">
              <SettingsTranscriptRetention v-if="selectedWorkspaceId" :workspace-id="selectedWorkspaceId" :can-change="workspaceAdmin" />
            </template>
            <template v-if="section.id === 'audit'">
              <SettingsAuditLog />
            </template>
          </main>
        </div>
      </div>
    </template>
    </UDashboardPanel>

    <UModal
      :open="activeAction !== undefined"
      :title="actionTitle"
      description="Changes are validated and saved directly to the active workspace."
    :dismissible="false"
    :close="false"
    :ui="{ content: 'w-full sm:max-w-xl', footer: 'justify-between' }"
    @close:prevent="requestCloseAction"
    @after:leave="restoreActionFocus"
  >
    <template #body>
      <form id="settings-action-form" class="space-y-5" @submit.prevent="submitAction">
        <UAlert
          v-if="actionErrorMessage"
          color="error"
          variant="soft"
          icon="i-lucide-triangle-alert"
          title="Settings could not be saved"
          :description="actionErrorMessage"
          role="alert"
        />
        <UAlert
          v-if="activeActionDirty"
          color="warning"
          variant="subtle"
          icon="i-lucide-pencil-line"
          title="Unsaved changes"
          description="Save or cancel before closing this dialog."
        />

        <UFormField
          v-if="activeAction === 'profile'"
          label="Display name"
          required
          :error="profileDirty && !profileValid ? 'Enter a display name.' : undefined"
        >
          <UInput v-model="profileDraft.name" autofocus class="w-full" autocomplete="name" />
        </UFormField>

        <template v-else-if="activeAction === 'workspace'">
          <UFormField
            label="Workspace name"
            required
            :error="workspaceDirty && !workspaceValid ? 'Enter a workspace name.' : undefined"
          >
            <UInput v-model="workspaceDraft.name" autofocus class="w-full" />
          </UFormField>
        </template>

        <template v-else-if="activeAction === 'invite'">
          <UFormField
            label="Email address"
            required
            :error="inviteDraft.email.length > 0 && !inviteValid ? 'Enter a valid email address.' : undefined"
          >
            <UInput v-model="inviteDraft.email" autofocus type="email" class="w-full" autocomplete="email" />
          </UFormField>
          <UFormField label="Workspace role" required>
            <USelect v-model="inviteDraft.role" :items="[{ label: 'Member', value: 'member' }, { label: 'Administrator', value: 'admin' }]" class="w-full" />
          </UFormField>
          <p class="text-sm text-muted">Administrators can manage workspace details, membership, runner grants, and connections.</p>
        </template>

        <template v-else-if="activeAction === 'connection'">
          <div class="grid gap-4 sm:grid-cols-2">
            <UFormField label="Provider" required>
              <USelect v-model="connectionDraft.provider" :items="[{ label: 'GitLab', value: 'gitlab' }, { label: 'GitHub', value: 'github' }, { label: 'Generic Git', value: 'generic_git' }]" class="w-full" />
            </UFormField>
            <UFormField label="Host" required><UInput v-model="connectionDraft.host" class="w-full" /></UFormField>
            <UFormField label="Owner or group" required><UInput v-model="connectionDraft.owner" autofocus class="w-full" /></UFormField>
            <UFormField label="Repository name" required><UInput v-model="connectionDraft.name" class="w-full" /></UFormField>
          </div>
          <UFormField label="Repository URL" hint="Optional"><UInput v-model="connectionDraft.repositoryUrl" type="url" class="w-full" /></UFormField>
          <UFormField label="Default branch" required><UInput v-model="connectionDraft.defaultTargetBranch" class="w-full" /></UFormField>
          <UFormField label="Owner" help="The Workspace, or the one Team the repository belongs to.">
            <USelect v-model="connectionDraft.teamId" :items="[{ label: 'Workspace', value: 'workspace' }, ...workspaceTeamList.map((team) => ({ label: team.name, value: team.id }))]" class="w-full" />
          </UFormField>
          <UAlert color="neutral" variant="subtle" title="No credential will be stored" description="Add runner-scoped credentials later from Agent boundaries." />
        </template>

        <template v-else-if="activeAction === 'forge'">
          <UFormField label="Forge" name="provider" required :error="forgeErrors.provider">
            <USelect
              id="forge-provider"
              v-model="forgeDraft.provider"
              :items="forgeTokenChoices.map((choice) => ({ label: choice.label, value: choice.value }))"
              placeholder="Choose a forge"
              class="w-full"
            />
            <template #error="{ error }"><span v-if="error" role="alert">{{ error }}</span></template>
          </UFormField>
          <UFormField label="Address" name="baseUrl" required :error="forgeErrors.baseUrl">
            <UInput id="forge-baseUrl" v-model="forgeDraft.baseUrl" type="url" inputmode="url" :placeholder="forgeAddressExample" class="w-full" />
            <template #error="{ error }"><span v-if="error" role="alert">{{ error }}</span></template>
          </UFormField>
          <UFormField label="Access token" name="accessToken" required :error="forgeErrors.accessToken">
            <UInput id="forge-accessToken" v-model="forgeDraft.accessToken" type="password" autocomplete="off" class="w-full" />
            <template #error="{ error }"><span v-if="error" role="alert">{{ error }}</span></template>
          </UFormField>
          <UButton v-if="gitlabTokenPage" :to="gitlabTokenPage" target="_blank" external label="Create the token on GitLab" icon="i-lucide-external-link" color="neutral" variant="link" />
          <details class="kitman-form-more">
            <summary>Custom certificate authority</summary>
            <UFormField class="mt-3" label="Custom CA reference" hint="Optional; an API environment variable starting KITMAN_FORGE_CA_"><UInput v-model="forgeDraft.customCaRef" class="w-full" /></UFormField>
          </details>
          <UAlert color="neutral" variant="subtle" title="Checked before it is kept" description="Kitman reads the account the token belongs to, reaches only public addresses over verified TLS, and encrypts the token. It is never shown again." />
        </template>

        <template v-else-if="activeAction === 'delivery'">
          <UFormField label="Default repository" hint="Operations may explicitly override this selection">
            <USelect
              v-model="deliveryDraft.defaultRepoBindingId"
              :items="[{ label: 'Require explicit selection', value: NoDefaultRepository }, ...(repoBindings.data.value ?? []).filter((binding) => binding.status === 'active').map((binding) => ({ label: repoBindingSummary(binding).title, value: binding.id }))]"
              class="w-full"
            />
          </UFormField>
          <UFormField label="Standard Task branch" required><UInput v-model="deliveryDraft.standardBranchTemplate" class="w-full" /></UFormField>
          <UFormField label="Epic branch" required><UInput v-model="deliveryDraft.epicBranchTemplate" class="w-full" /></UFormField>
          <UFormField label="Isolated child branch" required><UInput v-model="deliveryDraft.isolatedChildBranchTemplate" class="w-full" /></UFormField>
          <UAlert color="neutral" variant="subtle" title="TaskKey-only identity" description="Templates accept {taskKey} and {epicTaskKey}; titles are never parsed as identity." />
          <UFormField label="Hours per priority level" hint="Queued work gains a priority level each time it waits this long, so no Run waits forever behind more urgent ones" required>
            <UInputNumber v-model="deliveryDraft.hoursPerPriorityLevel" :min="1" :max="168" class="w-full" />
          </UFormField>
          <USwitch
            v-model="deliveryDraft.agentsStateScope"
            label="Agents must state a Task's scope"
            description="A Task an agent creates without a Promise is refused, with how to scope it"
          />
        </template>

        <template v-else-if="activeAction === 'releaseChannel'">
          <UFormField label="Release channel" required>
            <URadioGroup v-model="releaseChannelDraft" :items="releaseChannelChoices" />
          </UFormField>
        </template>

        <template v-else-if="activeAction === 'notifications'">
          <div class="space-y-4">
            <USwitch
              v-model="notificationsDraft.decisionsRequiringAttention"
              label="Decisions that need you"
              description="Surface approvals and decisions requiring your attention in your Inbox and in Approvals."
            />
            <USwitch
              v-model="notificationsDraft.workReadyForReview"
              label="Work ready for review"
              description="Surface completed work with its Task and evidence."
            />
          </div>
          <UAlert color="neutral" variant="subtle" title="In-app delivery only" description="Email and chat remain unavailable until a delivery connection is configured." />
        </template>
      </form>
    </template>
    <template #footer>
      <UButton label="Cancel" color="neutral" variant="ghost" @click="requestCloseAction" />
      <UButton
        form="settings-action-form"
        type="submit"
        label="Save changes"
        icon="i-lucide-check"
        :title="saveBlocker"
        :loading="activeMutation.isPending.value"
        :disabled="activeMutation.isPending.value || saveBlocker !== undefined"
      />
    </template>
    </UModal>
  </div>
</template>

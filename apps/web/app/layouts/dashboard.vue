<script setup lang="ts">
import {
  accountIdentity,
  authSessionSetupGuidance,
  authSessionSummary,
} from "~~/shared/types/auth-session";
import {
  navigationFor,
  type NavigationTeam,
  type NavigationView,
} from "~~/shared/types/route-contract";
import { selectedWorkspaceName as selectedWorkspaceNameFromDirectory } from "~~/shared/types/selection-labels";
import {
  directoryReadMessage,
  directoryReadState,
  shouldRejectSelectedDirectoryItem,
} from "../utils/directory-state";
import { runnerHealth } from "../utils/runner-health";
import { unsubscribeThisBrowser } from "../utils/push-devices";
import { setUpOffer } from "../utils/sign-in-landing";
import { readShortcut, type ShortcutState } from "../utils/shortcut-keys";
import { routeAfterWorkspaceSwitch, routeWorkTeam, searchTeam } from "../utils/route-team";
import { workspaceSwitcherItems } from "../utils/workspace-switcher";
import TaskShortcuts from "~/components/tasks/TaskShortcuts.vue";
import ShellDirectory from "~/components/shell/ShellDirectory.vue";
import SidebarLink from "~/components/shell/SidebarLink.vue";

const config = useRuntimeConfig();

const route = useRoute();

const selectedWorkspaceId = useSelectedWorkspaceId();

const contextSwitcher = useTeamContextSwitcher();

const workspaceDirectory = useWorkspaceDirectoryQuery(
  computed(() =>
    selectedWorkspaceId.value ? [selectedWorkspaceId.value] : [],
  ),
);

const authSession = useAuthSessionQuery(selectedWorkspaceId);

const personId = useSignedInPersonId(selectedWorkspaceId);

useLiveInvalidation(selectedWorkspaceId, personId);

useCharacterKeysPreference(personId);


const globalSearchOpen = ref(false);

const createWorkspaceOpen = ref(false);

const shortcutsOpen = ref(false);

const creating = ref<"project" | "vision">();

const newWork = useNewWork();

const pageTitle = usePageTitle();

const newTaskItem = { label: 'New task', icon: "i-lucide-plus", onSelect: () => (newWork.value = { what: 'task' }) };

const newRunItem = { label: 'New run', icon: "i-lucide-play", onSelect: () => (newWork.value = { what: 'run' }) };

// Inbox offers its own New run.
const newWorkItems = computed(() =>
  route.path.startsWith('/inbox') ? [newTaskItem] : [newTaskItem, newRunItem],
);

const signOutOpen = ref(false);

const signOutPending = ref(false);

const signOutError = ref("");

const authBoundary = useAuthBoundary();

const globalSearchTrigger = useTemplateRef<{ readonly $el?: HTMLElement }>(
  "globalSearchTrigger",
);

const accountTrigger = useTemplateRef<HTMLButtonElement>(
  "accountTrigger",
);

const workspaceSwitcherMenu = computed(() =>
  workspaceSwitcherItems({
    workspaces: workspaceDirectory.data.value ?? [],
    selectedWorkspaceId: selectedWorkspaceId.value,
    loading: workspaceDirectory.isPending.value,
    switchTo: (workspaceId) => void handleWorkspaceChange(workspaceId),
    create: () => {
      createWorkspaceOpen.value = true;
    },
  }),
);

const workspaceDirectoryState = computed(() =>
  directoryReadState({
    isPending: workspaceDirectory.isPending.value,
    data: workspaceDirectory.data.value,
    error: workspaceDirectory.error.value,
  }),
);

const scopeBoundaryState = workspaceDirectoryState;

type ShellDirectoryRead = {
  readonly teams: readonly NavigationTeam[];
  readonly accessibleTeams: readonly NavigationTeam[];
  readonly views: readonly NavigationView[];
};

const emptyDirectory: ShellDirectoryRead = { teams: [], accessibleTeams: [], views: [] };

const directory = shallowRef<ShellDirectoryRead>(emptyDirectory);

watch(selectedWorkspaceId, () => {
  directory.value = emptyDirectory;
});

const navigation = computed(() =>
  navigationFor({
    path: route.path,
    query: route.query,
    teams: directory.value.teams,
    views: directory.value.views,
  }),
);

const sidebarCollapsed = useMediaQuery(
  "(min-width: 600px) and (max-width: 1023.98px)",
);

const runners = useRunnerOperationsQuery(selectedWorkspaceId);

const health = computed(() =>
  runners.data.value ? runnerHealth(runners.data.value.items) : undefined,
);

const healthDot = {
  success: "bg-success",
  warning: "bg-warning",
  error: "bg-error",
  neutral: "bg-(--kitman-ink-faint)",
} as const;

const moreOpen = ref(false);

const sessionSummary = computed(() =>
  authSessionSummary(authSession.data.value, authSession.error.value, {
    workspaceName: selectedWorkspaceId.value
      ? selectedWorkspaceNameFromDirectory(
          selectedWorkspaceId.value,
          workspaceDirectory.data.value ?? [],
          workspaceDirectoryState.value
        )
      : undefined,
    workspaceSelected: Boolean(selectedWorkspaceId.value),
  }),
);

const identity = computed(() => accountIdentity(authSession.data.value));

const accountName = computed(() => identity.value?.name ?? sessionSummary.value.label);

const accountHeader = computed(() =>
  identity.value
    ? { label: identity.value.name, description: identity.value.email }
    : { label: sessionSummary.value.label, description: sessionSummary.value.detail },
);

const accountLabel = useTemplateRef<HTMLElement>("accountLabel");

const accountLabelTruncation = useTruncated(accountLabel, () => accountName.value);

const scopeCanRender = computed(
  () =>
    scopeBoundaryState.value === "available" ||
    navigation.value.scopeIndependent,
);

const scopeBoundaryMessage = computed(() =>
  directoryReadMessage(scopeBoundaryState.value, "workspace"),
);

const scopeBoundaryTitle = computed(() => {
  switch (scopeBoundaryState.value) {
    case "loading":
      return "Preparing your workspace";
    case "empty":
      return "Create your Workspace";
    case "forbidden":
      return "Workspace access needs attention";
    case "failed":
      return "Workspace context is unavailable";
    case "available":
      return "";
  }

  return "";
});

const scopeBoundaryTone = computed(() =>
  scopeBoundaryState.value === "forbidden" ||
  scopeBoundaryState.value === "failed"
    ? ("error" as const)
    : ("warning" as const),
);

const selectedWorkspaceLabel = computed(() =>
  selectedWorkspaceId.value
    ? selectedWorkspaceNameFromDirectory(
        selectedWorkspaceId.value,
        workspaceDirectory.data.value ?? [],
        workspaceDirectoryState.value
      )
    : "Choose a workspace",
);

const workspaceLabel = useTemplateRef<HTMLElement>("workspaceLabel");

const workspaceLabelTruncation = useTruncated(workspaceLabel, () => selectedWorkspaceLabel.value);

const accountInitials = computed(() => {
  const name = authSession.data.value?.actorType === "human"
    ? authSession.data.value.displayName
    : undefined;

  if (name) {
    return name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map(part => part.slice(0, 1))
      .join("")
      .toUpperCase();
  }

  const actorId = authSession.data.value?.actorId;

  return actorId ? actorId.slice(0, 2).toUpperCase() : "?";
});

watch(
  [workspaceDirectoryState, () => workspaceDirectory.data.value],
  ([state, workspaces]) => {
    if (!selectedWorkspaceId.value) return;

    if (
      shouldRejectSelectedDirectoryItem(
        state,
        workspaces,
        selectedWorkspaceId.value,
      )
    ) {
      contextSwitcher.clearScope("degraded");
    }
  },
);

const setupGuidance = computed(() =>
  authSessionSetupGuidance({
    apiBaseUrl: config.public.kitmanApiBaseUrl,
    workspaceSelected: Boolean(selectedWorkspaceId.value),
    sessionState: sessionSummary.value.state,
  }),
);

const globalSearchReturnFocusSelector = ref<string>('#global-search-trigger')

const paletteKeys = ['meta', 'k']

const paletteKeyText = useKeycapText(paletteKeys)

watch(
  () => route.fullPath,
  () => {
    moreOpen.value = false;
  },
);

watch(
  () => route.path,
  async () => {
    await nextTick();
    document
      .querySelector<HTMLElement>('#dashboard-main [data-slot="body"]')
      ?.scrollTo({ top: 0 });
  },
);

const setup = useWorkspaceSetupQuery(selectedWorkspaceId);

const setUp = computed(() => (setup.data.value ? setUpOffer(setup.data.value) : undefined));

const sendFeedbackOpen = ref(false);

const accountMenuItems = computed(() => [
  [
    {
      label: accountHeader.value.label,
      description: accountHeader.value.description,
      icon: "i-lucide-user-round",
      type: "label" as const,
    },
  ],
  [
    ...(setUp.value ? [{ ...setUp.value, icon: "i-lucide-rocket" }] : []),
    { label: "Profile", icon: "i-lucide-user-round", to: "/settings/profile" },
    { label: "Notification preferences", icon: "i-lucide-bell", to: "/settings/notifications" },
    {
      label: "Send feedback",
      icon: "i-lucide-message-square-heart",
      onSelect: () => {
        sendFeedbackOpen.value = true;
      },
    },
    {
      label: "Keyboard shortcuts",
      icon: "i-lucide-keyboard",
      onSelect: () => {
        shortcutsOpen.value = true;
      },
    },
  ],
  [
    {
      label: "Sign out",
      icon: "i-lucide-log-out",
      color: "primary" as const,
      onSelect: () => {
        signOutError.value = "";
        signOutOpen.value = true;
      },
    },
  ],
]);

function focusDashboardMain() {
  document.getElementById("dashboard-main")?.focus();
}

function openGlobalSearch(event?: Event) {
  const target = event?.currentTarget;
  globalSearchReturnFocusSelector.value =
    target instanceof HTMLElement && target.id.length > 0
      ? `#${target.id}`
      : '';
  globalSearchOpen.value = true;
}

function closeGlobalSearch() {
  globalSearchOpen.value = false;
}

function closeSignOut() {
  signOutOpen.value = false;
  void nextTick(() => accountTrigger.value?.focus({ preventScroll: true }));
}

async function signOut() {
  signOutPending.value = true;
  signOutError.value = "";

  try {
    const response = await fetch(kitmanApiUrl(config.public.kitmanApiBaseUrl, "/v1/auth/sign-out"), {
      method: "POST",
      credentials: "include",
    });

    if (!response.ok) throw new Error("Kitman could not end this session. Try again.");

    await unsubscribeThisBrowser().catch(error => {
      console.warn("This browser's push notifications did not stop.", error);
    });

    authBoundary.clear();
    signOutOpen.value = false;
    await navigateTo("/login");
  } catch (error) {
    signOutError.value =
      error instanceof Error ? error.message : "Kitman could not end this session. Try again.";
  } finally {
    signOutPending.value = false;
  }
}

const paletteTask = usePaletteTask();

const workTeam = computed(() =>
  routeWorkTeam({ path: route.path, query: route.query, teams: directory.value.accessibleTeams }),
);

/** Undefined outside a Team's page or `team` query; each form picks its own fallback. */
const newWorkTeamId = computed(() => workTeam.value?.id);

const globalSearchTeam = computed(() =>
  searchTeam({
    routeTeam: workTeam.value,
    memberTeams: directory.value.teams,
    accessibleTeams: directory.value.accessibleTeams,
  }),
);

/** Where G then T goes: the Task's Team on a Task, else the open Team, else the person's first. */
const teamTasks = computed(() => {
  const key =
    paletteTask.value?.teamKey ??
    navigation.value.teams.find((team) => team.open)?.key ??
    navigation.value.teams[0]?.key;

  return key === undefined ? undefined : `/work/teams/${encodeURIComponent(key)}`;
});

let shortcutState: ShortcutState = {};

/** Runs in the capture phase, so the key after G never reaches a list's own shortcuts. */
function handleShortcutKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented) return;

  const target = event.target instanceof HTMLElement ? event.target : null;

  const read = readShortcut(
    shortcutState,
    {
      key: event.key,
      at: event.timeStamp,
      target,
      meta: event.metaKey,
      ctrl: event.ctrlKey,
      alt: event.altKey,
    },
    { characterKeys: characterKeys.value, ...(teamTasks.value === undefined ? undefined : { teamTasks: teamTasks.value }) },
  );

  shortcutState = read.state;

  const shortcut = read.shortcut;

  if (shortcut === undefined) return;

  if (shortcut.kind === "palette") {
    event.preventDefault();

    if (!globalSearchOpen.value) openGlobalSearch();

    return;
  }

  if (document.querySelector('[role="dialog"], dialog[open]') !== null) return;

  if (shortcut.kind === "go") {
    event.preventDefault();
    void navigateTo(shortcut.to);
  } else if (pageSheets.value === 0) {
    event.preventDefault();
    shortcutsOpen.value = true;
  }
}

async function handleWorkspaceChange(workspaceId: string) {
  if (workspaceId === selectedWorkspaceId.value) return;

  const switched = await contextSwitcher.switchWorkspace(workspaceId);

  if (switched.kind !== "committed") return;

  const next = routeAfterWorkspaceSwitch(route.path, route.query);

  if (next) await navigateTo(next, { replace: true });
}

onMounted(() => {
  window.addEventListener("keydown", handleShortcutKeydown, { capture: true });
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", handleShortcutKeydown, { capture: true });
});
</script>

<template>
  <UDashboardGroup class="kitman-app-shell">
    <a
      href="#dashboard-main"
      class="kitman-skip-link"
      @click.prevent="focusDashboardMain"
    >
      Skip to main content
    </a>

    <ClientOnly>
      <ShellDirectory
        v-if="selectedWorkspaceId"
        :key="selectedWorkspaceId"
        :workspace-id="selectedWorkspaceId"
        @change="directory = $event"
      />
    </ClientOnly>

    <ClientOnly>
      <InboxTabIcon
        v-if="selectedWorkspaceId && personId"
        :workspace-id="selectedWorkspaceId"
        :user-id="personId"
      />
    </ClientOnly>

    <nav class="kitman-sidebar" aria-label="Main">
      <div class="kitman-sidebar-brand">
        <KitmanWordmark class="kitman-sidebar-wordmark" :height="28" />
        <svg class="kitman-sidebar-mark" viewBox="0 0 48 60" width="30" height="36" aria-hidden="true">
          <use href="#k-mark-small" fill="currentColor" />
        </svg>
      </div>

      <div class="kitman-nav-group">
        <SidebarLink
          v-for="item in navigation.top"
          :key="item.to"
          :to="item.to"
          :label="item.label"
          :icon="item.icon"
          :active="item.active"
          :collapsed="sidebarCollapsed"
        >
          <ClientOnly>
            <InboxRailCount
              v-if="item.count === 'inbox' && selectedWorkspaceId && personId"
              :workspace-id="selectedWorkspaceId"
              :user-id="personId"
            />
          </ClientOnly>
        </SidebarLink>
      </div>

      <div v-if="navigation.teams.length" class="kitman-nav-group">
        <NuxtLink to="/work/teams" class="kitman-nav-heading">Teams</NuxtLink>
        <template v-for="team in navigation.teams" :key="team.key">
          <SidebarLink
            :to="team.to"
            :label="team.name"
            :collapsed="sidebarCollapsed"
          >
            <template #icon>
              <span class="kitman-team-key" aria-hidden="true">{{ team.key.slice(0, 3) }}</span>
            </template>
            <ClientOnly>
              <TriageCount
                v-if="!team.open && team.id && selectedWorkspaceId"
                :workspace-id="selectedWorkspaceId"
                :team-id="team.id"
              />
            </ClientOnly>
          </SidebarLink>
          <div v-if="team.open" class="kitman-nav-sub">
            <SidebarLink
              v-for="item in team.entries"
              :key="item.label"
              :to="item.to"
              :label="item.label"
              :icon="item.icon"
              :active="item.active"
              :collapsed="sidebarCollapsed"
            >
              <ClientOnly>
                <TriageCount
                  v-if="item.count === 'triage' && team.id && selectedWorkspaceId"
                  :workspace-id="selectedWorkspaceId"
                  :team-id="team.id"
                />
              </ClientOnly>
            </SidebarLink>
          </div>
        </template>
      </div>

      <div class="kitman-nav-group">
        <p class="kitman-nav-heading">Workspace</p>
        <SidebarLink
          v-for="item in navigation.workspace"
          :key="item.to"
          :to="item.to"
          :label="item.label"
          :icon="item.icon"
          :active="item.active"
          :collapsed="sidebarCollapsed"
        />
      </div>

      <div v-if="navigation.favourites.length" class="kitman-nav-group">
        <p class="kitman-nav-heading">Favourites</p>
        <SidebarLink
          v-for="item in navigation.favourites"
          :key="item.to"
          :to="item.to"
          :label="item.label"
          :icon="item.icon"
          :active="item.active"
          :collapsed="sidebarCollapsed"
        />
      </div>

      <div class="kitman-sidebar-foot">
        <template v-for="item in navigation.footer" :key="item.to">
          <SidebarLink
            v-if="item.to === '/runners'"
            :to="health?.to ?? item.to"
            :label="health?.label ?? item.label"
            :summary="health?.summary"
            :active="item.active"
            :collapsed="sidebarCollapsed"
            class="kitman-runner-chip"
          >
            <template #icon>
              <span class="kitman-nav-icon grid place-items-center" aria-hidden="true">
                <span class="size-2 rounded-full" :class="healthDot[health?.tone ?? 'neutral']" />
              </span>
            </template>
            <span v-if="health" class="kitman-nav-detail" :title="health.detail">{{ health.detail }}</span>
            <KitmanKennel class="kitman-runner-kennel" />
          </SidebarLink>
          <SidebarLink
            v-else
            :to="item.to"
            :label="item.label"
            :icon="item.icon"
            :active="item.active"
            :collapsed="sidebarCollapsed"
          />
        </template>
        <UDropdownMenu
          :items="accountMenuItems"
          :content="{ side: 'right', align: 'end', sideOffset: 10 }"
          :ui="{ content: 'w-64' }"
        >
          <UTooltip
            :text="accountName"
            :disabled="!sidebarCollapsed && !accountLabelTruncation.truncated.value"
            :content="{ side: 'right', sideOffset: 8 }"
          >
            <button
              id="kitman-account-menu-trigger"
              ref="accountTrigger"
              type="button"
              class="kitman-nav-item"
              :aria-label="accountName"
              @pointerenter="accountLabelTruncation.measure"
              @focus="accountLabelTruncation.measure"
            >
              <span class="kitman-account-initials" aria-hidden="true">{{ accountInitials }}</span>
              <span ref="accountLabel" class="kitman-nav-label" aria-hidden="true">{{ accountName }}</span>
            </button>
          </UTooltip>
        </UDropdownMenu>
      </div>
    </nav>

    <main
      id="dashboard-main"
      class="flex min-h-0 min-w-0 flex-1 flex-col"
      tabindex="-1"
    >
      <header class="kitman-global-navbar">
        <div class="flex min-w-0 flex-1 items-center gap-3">
          <UDropdownMenu
            :items="workspaceSwitcherMenu"
            :content="{ align: 'start', side: 'bottom', sideOffset: 12 }"
            :ui="{ content: 'w-64' }"
          >
            <UTooltip
              :text="selectedWorkspaceLabel"
              :disabled="!workspaceLabelTruncation.truncated.value"
            >
              <button
                id="kitman-workspace-switcher-trigger"
                type="button"
                class="kitman-workspace-identity"
                :aria-label="`Switch workspace, current ${selectedWorkspaceLabel}`"
                @pointerenter="workspaceLabelTruncation.measure"
                @focus="workspaceLabelTruncation.measure"
              >
                <span class="kitman-workspace-avatar" aria-hidden="true">
                  {{ selectedWorkspaceLabel.slice(0, 1).toUpperCase() }}
                </span>
                <span class="block min-w-0">
                  <span ref="workspaceLabel" class="block truncate text-sm font-semibold text-highlighted">
                    {{ selectedWorkspaceLabel }}
                  </span>
                </span>
                <UIcon name="i-lucide-chevron-down" class="hidden size-3.5 text-muted lg:block" aria-hidden="true" />
              </button>
            </UTooltip>
          </UDropdownMenu>
          <p v-if="pageTitle" class="kitman-top-bar-title">{{ pageTitle }}</p>
        </div>
        <div class="kitman-top-bar-actions">
          <UButton
            id="global-search-trigger-top-bar"
            icon="i-lucide-search"
            aria-label="Search"
            color="neutral"
            variant="ghost"
            @click="openGlobalSearch($event)"
          />
          <UButton
            icon="i-lucide-plus"
            :aria-label="newTaskItem.label"
            color="neutral"
            variant="outline"
            @click="newTaskItem.onSelect()"
          />
        </div>
        <div class="kitman-header-search min-w-0 items-center gap-2">
          <button
            id="global-search-trigger"
            ref="globalSearchTrigger"
            type="button"
            class="kitman-global-search-trigger group"
            aria-keyshortcuts="Meta+K Control+K"
            :title="`Find anything (${paletteKeyText})`"
            @click="openGlobalSearch($event)"
          >
            <UIcon
              name="i-lucide-search"
              class="kitman-global-search-icon size-4"
              aria-hidden="true"
            />
            <span class="kitman-global-search-label">Search work and knowledge</span>
            <CommonKeycaps :keys="paletteKeys" class="flex-none" />
          </button>
          <UDropdownMenu
            :items="newWorkItems"
            :content="{ align: 'end' }"
          >
            <UButton
              icon="i-lucide-plus"
              label="New work"
              trailing-icon="i-lucide-chevron-down"
              color="neutral"
              variant="outline"
            />
          </UDropdownMenu>
        </div>
      </header>

      <div
        v-if="scopeBoundaryState !== 'available'"
        class="kitman-scope-boundary px-4 py-4 sm:px-6"
      >
        <UAlert
          :color="scopeBoundaryTone"
          variant="soft"
          :icon="
            scopeBoundaryState === 'loading'
              ? 'i-lucide-loader-circle'
              : scopeBoundaryState === 'empty'
                ? 'i-lucide-folder-search'
                : 'i-lucide-shield-alert'
          "
          :title="scopeBoundaryTitle"
          :description="scopeBoundaryMessage"
        >
          <template #actions>
            <div class="flex flex-wrap gap-2">
              <UButton
                label="Retry scope"
                icon="i-lucide-refresh-cw"
                color="neutral"
                variant="soft"
                :loading="workspaceDirectory.isFetching.value"
                @click="workspaceDirectory.refetch()"
              />
              <UButton
                v-if="
                  scopeBoundaryState !== 'loading' && !navigation.scopeIndependent
                "
                label="Open Settings"
                color="neutral"
                variant="ghost"
                to="/settings"
                no-prefetch
              />
            </div>
          </template>
        </UAlert>
        <CreateWorkspace v-if="scopeBoundaryState === 'empty'" />
      </div>

      <div
        v-show="scopeCanRender"
        class="kitman-paper min-h-0 min-w-0 flex-1"
        :aria-hidden="scopeCanRender ? undefined : 'true'"
        :inert="scopeCanRender ? undefined : true"
      >
        <slot />
      </div>
    </main>

    <nav class="kitman-mobile-bottom-nav" aria-label="Main">
      <NuxtLink
        v-for="item in navigation.mobile.primary"
        :key="item.to"
        :to="item.to"
        class="kitman-mobile-nav-item"
        :class="{ 'is-active': item.active }"
        :aria-current="item.active ? 'page' : undefined"
      >
        <UIcon :name="item.icon" class="size-5" aria-hidden="true" />
        <span>{{ item.label }}</span>
        <ClientOnly>
          <InboxRailCount
            v-if="item.count === 'inbox' && selectedWorkspaceId && personId"
            :workspace-id="selectedWorkspaceId"
            :user-id="personId"
          />
        </ClientOnly>
      </NuxtLink>
      <USlideover
        v-model:open="moreOpen"
        side="bottom"
        title="More"
        :description="selectedWorkspaceLabel"
        :ui="{ content: 'max-h-[85dvh]', body: 'p-2 sm:p-2' }"
      >
        <button
          id="kitman-mobile-more-trigger"
          type="button"
          class="kitman-mobile-nav-item"
        >
          <UIcon name="i-lucide-menu" class="size-5" aria-hidden="true" />
          <span>More</span>
        </button>
        <template #body>
          <nav aria-label="More">
            <ul class="grid gap-0.5">
              <li v-for="item in navigation.mobile.more" :key="item.to">
                <NuxtLink
                  :to="item.to"
                  class="kitman-more-item"
                  :aria-current="item.active ? 'page' : undefined"
                >
                  <UIcon :name="item.icon" class="size-5 shrink-0" aria-hidden="true" />
                  <span class="min-w-0 truncate">{{ item.label }}</span>
                </NuxtLink>
              </li>
            </ul>
          </nav>
        </template>
      </USlideover>
    </nav>

    <LazyGlobalSearchDialog
      v-if="globalSearchOpen"
      :setup-guidance="setupGuidance"
      :workspace-label="selectedWorkspaceLabel"
      :search-team-id="globalSearchTeam?.id ?? ''"
      :search-team-key="globalSearchTeam?.key"
      :scope-team-id="workTeam?.id"
      :return-focus-selector="globalSearchReturnFocusSelector"
      :teams="directory.teams"
      :views="directory.views"
      @close="closeGlobalSearch"
      :create="(what) => (what === 'task' || what === 'run' ? (newWork = { what }) : (creating = what))"
    />

    <TaskShortcuts v-if="shortcutsOpen" v-model:open="shortcutsOpen" shell />

    <template v-if="selectedWorkspaceId">
      <LazyMissionsMissionCreateModal
        v-if="creating === 'project'"
        :open="true"
        :workspace-id="selectedWorkspaceId"
        @update:open="creating = undefined"
      />
      <LazyVisionsVisionCreateModal
        v-if="creating === 'vision'"
        :open="true"
        :workspace-id="selectedWorkspaceId"
        @update:open="creating = undefined"
      />
      <LazyTasksTaskCreateModal
        v-if="newWork?.what === 'task'"
        :open="true"
        :workspace-id="selectedWorkspaceId"
        :team-id="newWorkTeamId"
        @update:open="newWork = undefined"
      />
      <LazyRunsNewRunDialog
        v-if="newWork?.what === 'run'"
        :open="true"
        :workspace-id="selectedWorkspaceId"
        :team-id="newWorkTeamId"
        :loop="newWork.loop"
        @update:open="newWork = undefined"
      />
    </template>

    <UModal
      v-model:open="createWorkspaceOpen"
      title="Create workspace"
      description="Name the workspace; Kitman opens it once it is created."
    >
      <template #body>
        <CreateWorkspace @created="createWorkspaceOpen = false" />
      </template>
    </UModal>

    <UModal
      v-model:open="sendFeedbackOpen"
      title="Send feedback to Kitman"
      description="You see exactly what is sent before it is sent."
    >
      <template #body>
        <SendFeedback v-if="selectedWorkspaceId" :workspace-id="selectedWorkspaceId" />
      </template>
    </UModal>

    <UModal
      :open="signOutOpen"
      title="Sign out of Kitman?"
      description="Your workspace and work remain unchanged. You can sign in again at any time."
      :dismissible="!signOutPending"
      @update:open="open => { if (!signOutPending) open ? signOutOpen = true : closeSignOut() }"
    >
      <template #body>
        <p v-if="signOutError" class="text-sm text-error" role="alert">
          {{ signOutError }}
        </p>
      </template>
      <template #footer>
        <div class="flex w-full flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <UButton
            label="Cancel"
            color="neutral"
            variant="ghost"
            :disabled="signOutPending"
            :title="signOutPending ? 'Wait until you are signed out' : undefined"
            @click="closeSignOut"
          />
          <UButton
            label="Sign out"
            icon="i-lucide-log-out"
            color="primary"
            :loading="signOutPending"
            @click="signOut"
          />
        </div>
      </template>
    </UModal>
  </UDashboardGroup>
</template>

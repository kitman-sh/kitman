<script setup lang="ts">
import type { PushDevice, PushEvent, PushSettings } from '@kitman/core'
import {
  applicationServerKeyOf,
  deviceLabelOf,
  pushApi,
  pushEventChoices,
  pushSupportOf,
  pushWorkerUrl,
  thisDeviceOf,
  type PushSupport
} from '~/utils/push-devices'

const apiBaseUrl = useKitmanApiBaseUrl()

const api = pushApi(apiBaseUrl)

const { baseURL } = useRuntimeConfig().app

const support = ref<PushSupport>()

const settings = ref<PushSettings>()

const thisDevice = ref<PushDevice>()

const loading = ref(true)

/** This browser's name for a new device, read once mounted. */
const browserLabel = ref('')

const saving = ref(false)

const failure = ref('')

const otherDevices = computed(() => settings.value?.devices.filter(device => device.id !== thisDevice.value?.id) ?? [])

const worker = () => navigator.serviceWorker.register(pushWorkerUrl(apiBaseUrl, baseURL))

const currentSupport = () =>
  pushSupportOf({
    serviceWorker: 'serviceWorker' in navigator,
    pushManager: 'PushManager' in window,
    permission: 'Notification' in window ? Notification.permission : undefined,
    userAgent: navigator.userAgent,
    standalone: window.matchMedia('(display-mode: standalone)').matches
  })

async function load() {
  loading.value = true
  failure.value = ''

  try {
    support.value = currentSupport()
    browserLabel.value = deviceLabelOf(navigator.userAgent)
    settings.value = await api.settings()

    const subscription =
      support.value === 'supported' ? await (await worker()).pushManager.getSubscription() : null

    thisDevice.value = await thisDeviceOf(settings.value.devices, subscription)
  } catch (error) {
    failure.value = error instanceof Error ? error.message : 'Push settings could not be read.'
  } finally {
    loading.value = false
  }
}

onMounted(load)

async function act(request: () => Promise<void>) {
  saving.value = true
  failure.value = ''

  try {
    await request()
    await load()
  } catch (error) {
    failure.value = error instanceof Error ? error.message : 'That did not save.'
  } finally {
    saving.value = false
  }
}

const turnOn = () =>
  act(async () => {
    const publicKey = settings.value?.publicKey

    if (publicKey === undefined) return

    if ((await Notification.requestPermission()) !== 'granted') {
      support.value = currentSupport()

      return
    }

    const registration = await worker()

    const subscription =
      (await registration.pushManager.getSubscription()) ??
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: applicationServerKeyOf(publicKey)
      }))

    await api.register(subscription, browserLabel.value, thisDevice.value?.events)
  })

const setEnabled = (device: PushDevice, enabled: boolean) =>
  act(async () => {
    await api.change(device.id, { enabled })
  })

const setEvent = (device: PushDevice, event: PushEvent, on: boolean) =>
  act(async () => {
    await api.change(device.id, {
      events: on ? [...device.events, event] : device.events.filter(chosen => chosen !== event)
    })
  })

const remove = (device: PushDevice) =>
  act(async () => {
    if (device.id === thisDevice.value?.id)
      await (await worker()).pushManager.getSubscription().then(subscription => subscription?.unsubscribe())

    await api.remove(device.id)
  })

function toggleThisDevice(on: boolean) {
  if (!on && thisDevice.value !== undefined) return setEnabled(thisDevice.value, false)

  // A device turned off still holds its subscription; registering again turns it back on.
  return turnOn()
}
</script>

<template>
  <section class="kitman-settings-section" aria-labelledby="push-heading">
    <div class="kitman-settings-section-heading">
      <div>
        <h2 id="push-heading">Push notifications</h2>
        <p>
          Hear when a Run needs your answer without watching it. Turn them on in each browser, or on a phone with
          Kitman added to its Home Screen.
        </p>
      </div>
    </div>
    <p v-if="loading && settings === undefined" class="text-sm text-muted" role="status">Reading your devices…</p>
    <UAlert v-else-if="failure" color="error" variant="soft" title="Push notifications" :description="failure">
      <template #actions>
        <UButton label="Retry" color="error" variant="soft" size="sm" @click="load" />
      </template>
    </UAlert>
    <template v-if="settings !== undefined">
      <p v-if="settings.publicKey === undefined" class="text-sm text-muted">
        This Kitman sends no push notifications: its operator has not set VAPID keys.
      </p>
      <p v-else-if="support === 'install'" class="text-sm text-muted">
        On iPhone and iPad, add Kitman to your Home Screen from the Share menu, then open it from there to turn them on.
      </p>
      <p v-else-if="support === 'unsupported'" class="text-sm text-muted">This browser cannot receive push notifications.</p>
      <p v-else-if="support === 'blocked'" class="text-sm text-muted">
        Notifications are blocked for Kitman in this browser. Allow them in the browser's site settings, then reload.
      </p>
      <div v-else-if="support === 'supported'" class="flex flex-col gap-3">
        <USwitch
          :model-value="thisDevice?.enabled === true"
          :disabled="saving"
          :label="`On this device (${thisDevice?.label ?? browserLabel})`"
          @update:model-value="toggleThisDevice"
        />
        <fieldset v-if="thisDevice?.enabled" class="flex flex-col gap-2 pl-1">
          <legend class="sr-only">What notifies this device</legend>
          <UCheckbox
            v-for="choice in pushEventChoices"
            :key="choice.event"
            :model-value="thisDevice.events.includes(choice.event)"
            :label="choice.label"
            :description="choice.help"
            :disabled="saving"
            @update:model-value="on => thisDevice && setEvent(thisDevice, choice.event, on === true)"
          />
        </fieldset>
      </div>
      <dl v-if="otherDevices.length" class="kitman-settings-rows kitman-settings-rows-detail">
        <div v-for="device in otherDevices" :key="device.id">
          <dt>
            <strong>{{ device.label }}</strong>
            <span>
              {{ pushEventChoices.filter(choice => device.events.includes(choice.event)).map(choice => choice.label).join(', ') || 'Nothing chosen' }}
            </span>
          </dt>
          <dd class="flex items-center gap-2">
            <USwitch
              :model-value="device.enabled"
              :disabled="saving"
              :aria-label="`Push to ${device.label}`"
              @update:model-value="on => setEnabled(device, on)"
            />
            <UButton
              icon="i-lucide-trash-2"
              color="neutral"
              variant="ghost"
              size="sm"
              :aria-label="`Remove ${device.label}`"
              :disabled="saving"
              :title="saving ? 'Wait for the other change to be saved' : undefined"
              @click="remove(device)"
            />
          </dd>
        </div>
      </dl>
    </template>
  </section>
</template>

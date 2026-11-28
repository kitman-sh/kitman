import type { NativeExtensionDescriptor } from '@kitman/core'
import { nativeExtensionIdentity } from '@kitman/core/extension'

/**
 * The Herdr backend's native execution extension. Exported from this
 * implementation-specific module; generic Agents, Steps, Loops, and Kits never
 * import it.
 */
export const herdrExecutionExtension: NativeExtensionDescriptor = {
  extensionId: 'herdr.execution',
  version: 1,
  target: 'runner_backend',
  requiredCapabilities: ['herdr.execution_client'],
  observability: { transcriptPolicy: 'metadata_only' }
}

export const herdrNativeExtensionIds: string[] = [nativeExtensionIdentity(herdrExecutionExtension)]

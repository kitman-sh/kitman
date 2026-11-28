import { guard } from './schema'
import { describe, expect, test } from 'vitest'
import { NativeExtensionDescriptor, NativeExtensionRef, nativeExtensionIdentity } from './index'

describe('native extension contracts', () => {
  test('validates namespaced, versioned references and descriptors', () => {
    const refValidator = guard(NativeExtensionRef)
    const descriptorValidator = guard(NativeExtensionDescriptor)

    expect(refValidator({ extensionId: 'herdr.execution', version: 1, policy: 'optional' })).toBe(true)
    expect(
      refValidator({
        extensionId: 'pi.native',
        version: 1,
        policy: 'required',
        requiredCapabilities: ['herdr.execution_client']
      })
    ).toBe(true)
    // Non-namespaced or secret-laden identities are rejected.
    expect(refValidator({ extensionId: 'herdr', version: 1, policy: 'optional' })).toBe(false)
    expect(refValidator({ extensionId: 'HERDR.execution', version: 1, policy: 'optional' })).toBe(false)
    expect(refValidator({ extensionId: 'herdr.execution', version: 1, policy: 'any' })).toBe(false)
    // Unknown namespaces remain valid for optional overlays (round-trip survival).
    expect(
      refValidator({
        extensionId: 'future.extension',
        version: 3,
        policy: 'optional',
        configuration: { maxChars: 1200 }
      })
    ).toBe(true)

    const descriptor: NativeExtensionDescriptor = {
      extensionId: 'herdr.execution',
      version: 1,
      target: 'runner_backend',
      requiredCapabilities: ['herdr.execution_client'],
      observability: { transcriptPolicy: 'metadata_only' }
    }

    expect(descriptorValidator(descriptor)).toBe(true)
    expect(nativeExtensionIdentity(descriptor)).toBe('herdr.execution@1')
    // Unsafe observability policies are rejected at the schema level.
    expect(descriptorValidator({ ...descriptor, observability: { transcriptPolicy: 'raw' } })).toBe(false)
  })
})

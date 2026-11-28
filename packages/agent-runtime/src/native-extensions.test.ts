import { guard } from '@kitman/core/schema'
import { describe, expect, test } from 'vitest'
import { NativeExtensionDescriptor } from '@kitman/core'
import { herdrExecutionExtension, herdrNativeExtensionIds } from './native-extensions'
import { herdrRunnerCapabilities } from './herdr-capabilities'

describe('native extension overlays', () => {
  test('exports the Herdr native extension from an implementation-specific module', () => {
    const descriptorValidator = guard(NativeExtensionDescriptor)
    expect(descriptorValidator(herdrExecutionExtension)).toBe(true)
    expect(herdrNativeExtensionIds).toEqual(['herdr.execution@1'])
    // The initial Herdr-plus-Pi runner advertises its native extension.
    expect(herdrRunnerCapabilities({ harnesses: { harnesses: ['pi'], unavailable: [] } }).nativeExtensions).toEqual([
      'herdr.execution@1'
    ])
    // Generic authoring surfaces never import this value; the descriptor is
    // namespaced and declares its capabilities and observability policy.
    expect(herdrExecutionExtension.target).toBe('runner_backend')
    expect(herdrExecutionExtension.requiredCapabilities).toEqual(['herdr.execution_client'])
    expect(herdrExecutionExtension.observability).toEqual({ transcriptPolicy: 'metadata_only' })
  })
})

import type { WorkspaceSetup } from '@kitman/core'
import { onboardingPath } from '~~/shared/types/auth-session'
import { appDefaultPath } from '~~/shared/types/route-contract'
import { onboardingView } from './setup-steps'

export const signInLanding = (setup: WorkspaceSetup) =>
  setup.onboardingSeenAt === null ? onboardingPath : appDefaultPath

export const setUpOffer = (setup: WorkspaceSetup) =>
  onboardingView(setup).complete ? undefined : { label: 'Set up Kitman', to: onboardingPath }

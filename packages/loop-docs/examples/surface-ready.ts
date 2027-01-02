// #region ready
import { defineReady } from '@kitman-sh/sdk/surface'

export default defineReady(async ({ address }) => {
  const response = await fetch(address)

  return response.ok ? { ready: true } : { ready: false, reason: `it answers ${response.status}` }
})
// #endregion

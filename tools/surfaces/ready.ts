import { defineReady } from '@kitman-sh/sdk/surface'

const probe = async (label: string, url: string, timeoutMs: number): Promise<string | undefined> => {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })

    if (!response.ok) return `${label} answered ${response.status}`

    return undefined
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)

    return `${label} is not ready: ${message}`
  }
}

export default defineReady(async ({ address }) => {
  const apiPort = process.env.API_PORT?.trim()

  if (!apiPort) return { ready: false, reason: 'API_PORT is not set' }

  const apiProblem = await probe('API health endpoint', `http://localhost:${apiPort}/v1/health`, 5_000)

  if (apiProblem !== undefined) return { ready: false, reason: apiProblem }

  const webProblem = await probe('web root', `${address.replace(/\/$/, '')}/`, 30_000)

  if (webProblem !== undefined) return { ready: false, reason: webProblem }

  return { ready: true }
})

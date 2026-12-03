/**
 * Optional local ChatGPT Content Studio probe hook for Gemini's existing poller.
 * Read-only against local archive metadata; never touches Notion or private files; fail-open.
 */

import path from 'node:path'
import { promises as fs } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const DEFAULT_CONTENT_STUDIO_BRIDGE =
  '<repo-dir>\\server\\poller_bridge.mjs'

export async function runContentSyncProbe({
  bridgePath = process.env.AB_CONTENT_BRIDGE_PATH || DEFAULT_CONTENT_STUDIO_BRIDGE,
  configPath = process.env.CHATGPT_STUDIO_CONFIG || '',
  checkListener = true,
} = {}) {
  const resolved = path.resolve(bridgePath)
  try {
    await fs.access(resolved)
  } catch {
    return { ok: true, skipped: true, reason: 'content_studio_not_present', bridgePath: resolved }
  }

  try {
    const mod = await import(pathToFileURL(resolved).href)
    if (typeof mod.runLocalContentProbe !== 'function') {
      return { ok: false, skipped: false, error: 'runLocalContentProbe export missing' }
    }
    return await mod.runLocalContentProbe({ configPath, checkListener })
  } catch (error) {
    return {
      ok: false,
      skipped: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

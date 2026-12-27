/**
 * Single rAF-coalesced MutationObserver for Tavern message decoration.
 *
 * Strictly inert when the active session has `binding.enabled === false`.
 * Uses verified DSH 0.2.2-rc.5 chat DOM selectors first, with legacy fallbacks,
 * and strictly excludes reasoning/thinking, turn-process, user, steering, hidden,
 * and Tavern UI containers. Disposes cleanly inside `ctx.effect`.
 */

import { clientExtensionRuntime } from '../extension-bridge'
import { stCompatRuntime } from '../st-compat-runtime'
import { stChatDomBridge } from '../st-dom-bridge'
import { tavernStore } from '../store'
import {
  decorateMessageElement,
  disposeAllMessageDecorations,
  pruneDisconnectedDecorations,
} from './display-pipeline'
import { disposeAllHuds } from './sandbox-hud'
import { disposeStageBackdrop, syncStageBackdrop } from './stage-backdrop'
import type { SessionDetailResponse } from '../../core/api-contract'
import { extractCleanMessageText } from './dom-utils'

export const ASSISTANT_SELECTORS = [
  // Verified DSH 0.2.2-rc.5 assistant response selectors (first priority)
  '[data-chat-flow-kind="assistant-step"][data-chat-group-part="response"]',
  '[data-chat-group-part="response"]',
  '[data-chat-flow-kind="assistant-step"]:not([data-chat-group-part="reasoning"])',
  // Legacy fallback selectors
  '[data-role="assistant"] .markdown-body',
  '[data-role="assistant"] [data-markdown]',
  '[data-message-role="assistant"]',
  '[data-variant="assistant"]',
].join(', ')

const USER_MESSAGE_SELECTORS = [
  '[data-chat-flow-kind="user"]',
  '[data-role="user"] .markdown-body',
  '[data-message-role="user"]',
].join(', ')

function isLikelyTavernGreetingBubble(el: HTMLElement, detail: SessionDetailResponse): boolean {
  const text = extractCleanMessageText(el)
  if (!text || text.length < 40) return false
  const normText = text.replace(/\s+/g, ' ').slice(0, 120).toLowerCase()
  for (const g of detail.greetings || []) {
    const head = g
      .replace(/\{\{char\}\}/gi, detail.card?.name || '')
      .replace(/\{\{user\}\}/gi, detail.persona?.name || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60)
      .toLowerCase()
    if (head.length >= 24 && normText.includes(head.slice(0, 32))) return true
  }
  if (
    /<img\s*=\s*["']?[^"'\s>]+/i.test(text) ||
    /<p\b[^>]*>\s*!\[[^\]]*\]\(https?:\/\//i.test(text) ||
    /^\s*\[(?:date|location|日期|地点)\s*[:：]/i.test(text)
  ) {
    return true
  }
  return false
}

function collectGreetingBubbleTargets(
  root: ParentNode | null,
  detail: SessionDetailResponse,
): HTMLElement[] {
  if (!root || typeof root.querySelectorAll !== 'function') return []
  const candidates = Array.from(root.querySelectorAll<HTMLElement>(USER_MESSAGE_SELECTORS))
  const out: HTMLElement[] = []
  for (const el of candidates) {
    if (el.closest('[contenteditable="true"], .tv3-workspace, .tv3-sidebar, .tv3-modal, [data-tv3-trailer="1"]')) {
      continue
    }
    let nested = false
    for (const prev of out) {
      if (prev.contains(el)) {
        nested = true
        break
      }
    }
    if (nested) continue
    if (isLikelyTavernGreetingBubble(el, detail)) {
      out.push(el)
    }
  }
  return out
}

const EXCLUDED_ANCESTOR_SELECTORS = [
  '[data-chat-group-part="reasoning"]',
  '[data-variant="think"]',
  '[data-chat-flow-kind="turn-process"]',
  '[data-chat-flow-kind="user"]',
  '[data-chat-steering-batch]',
  '[hidden]',
  '[data-role="user"]',
  '[data-message-role="user"]',
  '[data-variant="user"]',
  '[contenteditable="true"]',
  '.tv3-workspace',
  '.tv3-sidebar',
  '.tv3-modal',
  '.tv3-hud-host',
  '.tv3-hud-float',
  '[data-tv3-trailer="1"]',
].join(', ')

const OWN_MUTATION_CONTAINERS = [
  '[data-tv3-trailer="1"]',
  '[data-tv3-rp-styled="1"]',
  '.tv3-workspace',
  '.tv3-sidebar',
  '.tv3-modal',
  '.tv3-modal-backdrop',
  '.tv3-toast-host',
  '.tv3-hud-host',
  '.tv3-hud-float',
].join(', ')

function isOnlyOwnDecoratedNodes(nodes: NodeList): boolean {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]
    if (!(n instanceof HTMLElement)) {
      return false
    }
    if (n.dataset.tv3Trailer !== '1' && n.dataset.tv3RpStyled !== '1') {
      return false
    }
  }
  return true
}

export function collectMessageTargets(root: ParentNode | null = typeof document !== 'undefined' ? document : null): HTMLElement[] {
  if (!root || typeof root.querySelectorAll !== 'function') return []
  const candidates = Array.from(root.querySelectorAll<HTMLElement>(ASSISTANT_SELECTORS))
  const seen = new Set<HTMLElement>()
  const out: HTMLElement[] = []

  for (const el of candidates) {
    if (seen.has(el)) continue
    if (el.closest(EXCLUDED_ANCESTOR_SELECTORS)) continue
    // If an outer assistant-step wraps a dedicated response part, prefer the inner response part
    if (
      !el.matches('[data-chat-group-part="response"]') &&
      el.querySelector('[data-chat-group-part="response"]')
    ) {
      continue
    }
    // Skip nested containers if an ancestor is already selected
    let nested = false
    for (const prev of out) {
      if (prev.contains(el)) {
        nested = true
        break
      }
    }
    if (nested) continue
    seen.add(el)
    out.push(el)
  }

  return out
}

/**
 * Start the single unified DOM observer. Returns a disposer for `ctx.effect`.
 */
export function startTavernObserver(): () => void {
  if (typeof document === 'undefined' || !document.body || typeof MutationObserver === 'undefined') {
    return () => {}
  }

  let rafId = 0
  let disposed = false
  let lastSessionKey = ''
  let sweepingOwnDom = false

  const sweep = () => {
    rafId = 0
    if (disposed) return
    const detail = tavernStore.getActiveSessionDetail()
    if (!detail || !detail.binding.enabled) {
      if (lastSessionKey) {
        lastSessionKey = ''
        disposeAllMessageDecorations()
      }
      disposeStageBackdrop()
      stChatDomBridge.clear()
      return
    }
    const snap = tavernStore.getSnapshot()
    if (!snap.bootstrap && !snap.loading) {
      void tavernStore.loadBootstrap()
    }

    syncStageBackdrop(detail, snap.bootstrap?.config ?? null)
    pruneDisconnectedDecorations()
    sweepingOwnDom = true
    let targets: HTMLElement[] = []
    try {
      targets = collectMessageTargets(document)
      for (let i = 0; i < targets.length; i++) {
        const depth = (targets.length - 1 - i) * 2
        decorateMessageElement(targets[i]!, detail, depth)
      }
      const greetingTargets = collectGreetingBubbleTargets(document, detail)
      for (let i = 0; i < greetingTargets.length; i++) {
        decorateMessageElement(greetingTargets[i]!, detail, targets.length * 2 + 1, {
          isGreetingBubble: true,
        })
      }
    } finally {
      // 清空本次 sweep 自身产生的 DOM 变更记录，彻底杜绝自激循环频闪
      observer.takeRecords()
      sweepingOwnDom = false
    }
    if (stCompatRuntime.hasActiveCompat()) {
      stChatDomBridge.sync(targets, detail, (ev, payload) =>
        clientExtensionRuntime.publicApi.eventSource.emit(ev, payload),
      )
    } else {
      stChatDomBridge.clear()
    }
  }

  const scheduleSweep = () => {
    if (disposed || rafId) return
    const detail = tavernStore.getActiveSessionDetail()
    if (!detail || !detail.binding.enabled) return
    rafId = window.requestAnimationFrame(sweep)
  }

  const syncWithStore = () => {
    if (disposed) return
    const detail = tavernStore.getActiveSessionDetail()
    if (!detail || !detail.binding.enabled) {
      if (lastSessionKey) {
        lastSessionKey = ''
        disposeAllMessageDecorations()
      }
      disposeStageBackdrop()
      stChatDomBridge.clear()
      return
    }
    const snap = tavernStore.getSnapshot()
    if (!snap.bootstrap && !snap.loading) {
      void tavernStore.loadBootstrap()
    }
    syncStageBackdrop(detail, snap.bootstrap?.config ?? null)
    const nextKey = `${detail.sessionId}:${detail.card?.id ?? ''}`
    if (lastSessionKey && lastSessionKey !== nextKey) {
      disposeAllMessageDecorations()
    }
    lastSessionKey = nextKey
    scheduleSweep()
  }

  const observer = new MutationObserver((mutations) => {
    if (disposed || sweepingOwnDom) return
    const detail = tavernStore.getActiveSessionDetail()
    if (!detail || !detail.binding.enabled) return

    // Ignore mutations coming exclusively from our own UI & trailers
    let relevant = false
    for (const m of mutations) {
      const target = m.target instanceof HTMLElement ? m.target : m.target.parentElement
      if (target && target.closest(OWN_MUTATION_CONTAINERS)) {
        continue
      }
      if (
        m.type === 'childList' &&
        (m.addedNodes.length > 0 || m.removedNodes.length > 0) &&
        isOnlyOwnDecoratedNodes(m.addedNodes) &&
        isOnlyOwnDecoratedNodes(m.removedNodes)
      ) {
        continue
      }
      relevant = true
      break
    }
    if (relevant) scheduleSweep()
  })

  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-streaming', 'data-chat-running', 'class', 'hidden', 'data-turn-process-hidden'],
  })

  const unsubStore = tavernStore.subscribe(() => {
    syncWithStore()
  })
  const unsubStCompat = stCompatRuntime.subscribe(() => {
    scheduleSweep()
  })

  // Initial pass if already on an enabled session
  syncWithStore()

  const onVisibilityChange = () => {
    if (!disposed && !document.hidden) {
      scheduleSweep()
    }
  }
  document.addEventListener('visibilitychange', onVisibilityChange)

  // Heartbeat: on web reload the message DOM may render AFTER the initial sweep
  // and no further mutations arrive, leaving messages undecorated. Skip when
  // hidden/backgrounded to avoid wasting CPU/battery.
  const heartbeat = window.setInterval(() => {
    if (!disposed && !document.hidden) scheduleSweep()
  }, 4000)

  return () => {
    disposed = true
    window.clearInterval(heartbeat)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    if (rafId) {
      window.cancelAnimationFrame(rafId)
      rafId = 0
    }
    observer.disconnect()
    unsubStore()
    unsubStCompat()
    stChatDomBridge.clear()
    disposeAllMessageDecorations()
    disposeAllHuds()
    disposeStageBackdrop()
  }
}

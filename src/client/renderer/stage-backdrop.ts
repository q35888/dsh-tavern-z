/**
 * Immersive Tavern Stage Backdrop (strictly scoped to active Tavern sessions).
 *
 * Renders a soft, theme-aware blurred atmosphere backdrop behind the chat pane
 * using the session's selected backdrop, greeting cover, card background, gallery image,
 * or character portrait. Immediately unmounts on non-Tavern sessions or disposal.
 */

import type { SessionDetailResponse } from '../../core/api-contract'
import { parseGreetingMeta } from '../../core/greeting-parser'
import type { TavernConfig } from '../../core/types'

let backdropEl: HTMLDivElement | null = null
let backdropImg: HTMLImageElement | null = null
let currentSrc = ''
let currentOpacity = -1
let currentBlur = -1

/**
 * 为外链图片构造安全代理兜底地址（解决 imgchest 等图床防盗链/403 裂图）。
 */
export function buildMediaProxyUrl(rawUrl: string): string {
  return `/api/tavern/media-proxy?url=${encodeURIComponent(rawUrl)}`
}

/**
 * 给任意 <img> 挂载防盗链与一次代理兜底，避免外链图床裂图。
 */
export function attachSafeImageFallback(img: HTMLImageElement, url: string): void {
  img.referrerPolicy = 'no-referrer'
  img.src = url
  if (/^https?:\/\//i.test(url)) {
    img.addEventListener(
      'error',
      () => {
        if (img.dataset.tv3Proxied === '1') return
        img.dataset.tv3Proxied = '1'
        img.src = buildMediaProxyUrl(url)
      },
      { once: true },
    )
  }
}

export function resolveEffectiveBackdropUrl(detail: SessionDetailResponse | null): string | null {
  if (!detail?.binding.enabled || !detail.card) return null
  // 空字符串代表用户明确关闭当前会话的背景层
  if (detail.binding.backdropUrl === '') return null
  if (typeof detail.binding.backdropUrl === 'string' && detail.binding.backdropUrl.trim()) {
    return detail.binding.backdropUrl.trim()
  }

  // 若当前选定开场白自带场景配图，优先使用该场景配图增强代入感
  const greetings = detail.greetings ?? []
  const idx = Math.min(Math.max(0, detail.binding.greetingIndex ?? 0), Math.max(0, greetings.length - 1))
  const activeGreeting = greetings[idx]
  if (activeGreeting) {
    const meta = parseGreetingMeta(activeGreeting, idx, {
      char: detail.card.name,
      user: detail.persona?.name,
    })
    if (meta.coverImage) return meta.coverImage
  }

  if (detail.card.backgroundImage) return detail.card.backgroundImage
  if (detail.card.gallery && detail.card.gallery.length > 0 && detail.card.gallery[0]?.uri) {
    return detail.card.gallery[0].uri
  }
  if (detail.card.avatar) return detail.card.avatar
  return null
}

export function disposeStageBackdrop(): void {
  if (backdropEl) {
    backdropEl.remove()
    backdropEl = null
  }
  backdropImg = null
  currentSrc = ''
  currentOpacity = -1
  currentBlur = -1
}

export function syncStageBackdrop(
  detail: SessionDetailResponse | null,
  config?: TavernConfig | null,
): void {
  if (typeof document === 'undefined' || !document.body) return
  if (!detail || !detail.binding.enabled || config?.enableStageBackdrop === false) {
    disposeStageBackdrop()
    return
  }

  const nextUrl = resolveEffectiveBackdropUrl(detail)
  if (!nextUrl) {
    disposeStageBackdrop()
    return
  }

  const opacity =
    typeof config?.backdropOpacity === 'number' && Number.isFinite(config.backdropOpacity)
      ? Math.min(Math.max(config.backdropOpacity, 0.04), 0.45)
      : 0.16
  const blur =
    typeof config?.backdropBlur === 'number' && Number.isFinite(config.backdropBlur)
      ? Math.min(Math.max(Math.round(config.backdropBlur), 0), 24)
      : 8

  if (!backdropEl || !backdropEl.isConnected) {
    const wrap = document.createElement('div')
    wrap.className = 'tv3-stage-backdrop'
    wrap.dataset.tv3StageBackdrop = '1'
    wrap.dataset.tv3Trailer = '1'
    wrap.setAttribute('aria-hidden', 'true')

    const img = document.createElement('img')
    img.className = 'tv3-stage-backdrop-img'
    img.alt = ''
    const vignette = document.createElement('div')
    vignette.className = 'tv3-stage-backdrop-vignette'

    wrap.appendChild(img)
    wrap.appendChild(vignette)
    document.body.appendChild(wrap)
    backdropEl = wrap
    backdropImg = img
    currentSrc = ''
    currentOpacity = -1
    currentBlur = -1
  }

  if (backdropImg && currentSrc !== nextUrl) {
    currentSrc = nextUrl
    delete backdropImg.dataset.tv3Proxied
    attachSafeImageFallback(backdropImg, nextUrl)
  }
  if (backdropImg && (currentOpacity !== opacity || currentBlur !== blur)) {
    currentOpacity = opacity
    currentBlur = blur
    backdropImg.style.opacity = String(opacity)
    backdropImg.style.filter = blur > 0 ? `blur(${blur}px) saturate(1.15)` : 'saturate(1.08)'
  }
}

/**
 * Reversible, zero-innerHTML RP Narrative Typography Pass.
 *
 * Enhances assistant roleplay messages in-place without mutating DSH logs:
 *  - Converts unrendered Markdown `*action*` / `**emphasis**` pairs into clean `<em>` / `<strong>`
 *    so stray asterisks never leak in prose.
 *  - Wraps Chinese (`“...”`, `「...」`, `『...』`) and English (`"..."`) spoken dialogue in
 *    `.tv3-rp-dialogue` spans for visual novel readability.
 *  - Restores every replaced Text node verbatim on `dispose()`.
 */

import type { CardAssetEntry } from '../../core/types'
import {
  ELEMENT_NODE,
  REASONING_SELECTOR,
  TEXT_NODE,
  hasClassToken,
  isOwnOverlayElement,
  isReasoningElement,
  matchesSelector,
} from './dom-utils'
import { findMatchingCardAsset, formatEmotionLabel, openNativeImageLightbox } from './native-cards'
import { attachSafeImageFallback } from './stage-backdrop'

const SKIP_TAGS = new Set([
  'PRE',
  'CODE',
  'SCRIPT',
  'STYLE',
  'TEXTAREA',
  'INPUT',
  'BUTTON',
  'SUMMARY',
  'A',
  'KBD',
  'SAMP',
  'SVG',
  'IFRAME',
])

// 顺序优先级：粗体 **...** → 单星号动作/拟声 *...* → 中文引号对话 → 英文双引号对话
const RP_INLINE_TOKEN_RE =
  /(\*\*[^*\r\n]{1,180}?\*\*|\*(?!\s)[^*\r\n]{1,180}?(?<!\s)\*|“[^”\r\n]{1,420}”|「[^」\r\n]{1,420}」|『[^』\r\n]{1,420}』|(?<![A-Za-z0-9_])"[^"\r\n]{2,420}"(?![A-Za-z0-9_]))/g

const INLINE_ASSET_IMG_RE =
  /<img\s*=\s*(?:"([^"\r\n<>]{1,160})"|'([^'\r\n<>]{1,160})'|([^\s>"'<>]{1,160}))\s*\/?>/gi

interface ReplacementRecord {
  original: Text
  inserted: Node[]
}

function shouldSkipSubtree(el: HTMLElement): boolean {
  const tag = el.tagName.toUpperCase()
  if (SKIP_TAGS.has(tag)) return true
  if (el.dataset?.tv3Folded === '1' || el.getAttribute?.('data-tv3-folded') === '1') return true
  if (el.dataset?.tv3RpStyled === '1' || el.getAttribute?.('data-tv3-rp-styled') === '1') return true
  if (
    hasClassToken(el, 'md-code-block') ||
    matchesSelector(el, '[data-code-block-banner], [data-code-block-content]')
  ) {
    return true
  }
  if (matchesSelector(el, REASONING_SELECTOR)) return true
  if (isOwnOverlayElement(el)) return true
  return false
}

function buildStyledNode(token: string): Node | null {
  if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
    const inner = token.slice(2, -2)
    if (!inner.trim()) return null
    const strong = document.createElement('strong')
    strong.className = 'tv3-rp-strong'
    strong.dataset.tv3RpStyled = '1'
    strong.dataset.tv3RawToken = token
    strong.textContent = inner
    return strong
  }
  if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
    const inner = token.slice(1, -1)
    if (!inner.trim()) return null
    const em = document.createElement('em')
    em.className = 'tv3-rp-action'
    em.dataset.tv3RpStyled = '1'
    em.dataset.tv3RawToken = token
    em.textContent = inner
    return em
  }
  if (
    (token.startsWith('“') && token.endsWith('”')) ||
    (token.startsWith('「') && token.endsWith('」')) ||
    (token.startsWith('『') && token.endsWith('』')) ||
    (token.startsWith('"') && token.endsWith('"'))
  ) {
    // 跳过疑似 HTML 属性片段或标签文本
    if (token.includes('<') && token.includes('>')) return null
    const span = document.createElement('span')
    span.className = 'tv3-rp-dialogue'
    span.dataset.tv3RpStyled = '1'
    span.dataset.tv3RawToken = token
    span.textContent = token
    return span
  }
  return null
}

/**
 * 将正文中匹配角色卡真实立绘资产的 `<img="Aria/pride">` 标签原地替换为可点击放大的表情立绘卡片。
 * 严格零 innerHTML，且在 dispose() 时完整还原原 Text 节点。
 */
export function applyInlineAssetImagePass(
  root: HTMLElement,
  assets: readonly CardAssetEntry[] | undefined,
): { renderedNames: Set<string>; dispose: () => void } {
  const renderedNames = new Set<string>()
  if (!root || !assets?.length || isReasoningElement(root) || typeof document === 'undefined') {
    return { renderedNames, dispose: () => {} }
  }

  const replacements: ReplacementRecord[] = []
  const textNodes: Text[] = []

  const collect = (node: Node) => {
    if (node.nodeType === TEXT_NODE) {
      const val = node.nodeValue || ''
      if (val && /<img\s*=/i.test(val)) textNodes.push(node as Text)
      return
    }
    if (node.nodeType !== ELEMENT_NODE) return
    const el = node as HTMLElement
    if (shouldSkipSubtree(el)) return
    for (let i = 0; i < el.childNodes.length; i++) {
      collect(el.childNodes[i]!)
    }
  }

  for (let i = 0; i < root.childNodes.length; i++) {
    collect(root.childNodes[i]!)
  }

  for (const textNode of textNodes) {
    const parent = textNode.parentNode
    if (!parent) continue
    const raw = textNode.nodeValue || ''
    INLINE_ASSET_IMG_RE.lastIndex = 0
    let match: RegExpExecArray | null
    let lastIdx = 0
    const inserted: Node[] = []
    let matchedAny = false

    while ((match = INLINE_ASSET_IMG_RE.exec(raw)) !== null) {
      const assetName = (match[1] || match[2] || match[3] || '').trim()
      const hit = assetName ? findMatchingCardAsset(assetName, assets) : null
      if (!hit) continue
      if (match.index > lastIdx) {
        inserted.push(document.createTextNode(raw.slice(lastIdx, match.index)))
      }
      const label = formatEmotionLabel(assetName) || hit.name
      const wrap = document.createElement('span')
      wrap.className = 'tv3-inline-expr'
      wrap.dataset.tv3RpStyled = '1'
      wrap.dataset.tv3RawToken = match[0]
      const img = document.createElement('img')
      img.className = 'tv3-inline-expr-img'
      img.alt = label
      attachSafeImageFallback(img, hit.uri)
      img.addEventListener('click', () => openNativeImageLightbox(hit.uri, label))
      wrap.appendChild(img)
      if (label) {
        const cap = document.createElement('span')
        cap.className = 'tv3-inline-expr-cap'
        cap.textContent = label
        wrap.appendChild(cap)
      }
      inserted.push(wrap)
      renderedNames.add(assetName.toLowerCase())
      lastIdx = match.index + match[0].length
      matchedAny = true
    }

    if (!matchedAny) continue
    if (lastIdx < raw.length) {
      inserted.push(document.createTextNode(raw.slice(lastIdx)))
    }
    for (const node of inserted) {
      parent.insertBefore(node, textNode)
    }
    parent.removeChild(textNode)
    replacements.push({ original: textNode, inserted })
  }

  let disposed = false
  return {
    renderedNames,
    dispose: () => {
      if (disposed) return
      disposed = true
      for (let i = replacements.length - 1; i >= 0; i--) {
        const rec = replacements[i]!
        const first = rec.inserted.find((n) => n.parentNode !== null)
        const parent = first?.parentNode
        if (parent && first) {
          parent.insertBefore(rec.original, first)
        }
        for (const n of rec.inserted) {
          if (n.parentNode) n.parentNode.removeChild(n)
        }
      }
      replacements.length = 0
    },
  }
}
/**
 * Apply reversible narrative typography enhancements to a decorated assistant message element.
 */
export function applyNarrativeTypographyPass(root: HTMLElement): () => void {
  if (!root || isReasoningElement(root) || typeof document === 'undefined') {
    return () => {}
  }

  root.classList.add('tv3-rp-prose')
  const replacements: ReplacementRecord[] = []
  const textNodes: Text[] = []

  const collectTextNodes = (node: Node) => {
    if (node.nodeType === TEXT_NODE) {
      const val = node.nodeValue || ''
      if (val && /[*“「『"]/.test(val)) {
        textNodes.push(node as Text)
      }
      return
    }
    if (node.nodeType !== ELEMENT_NODE) return
    const el = node as HTMLElement
    if (shouldSkipSubtree(el)) return
    for (let i = 0; i < el.childNodes.length; i++) {
      collectTextNodes(el.childNodes[i]!)
    }
  }

  for (let i = 0; i < root.childNodes.length; i++) {
    collectTextNodes(root.childNodes[i]!)
  }

  for (const textNode of textNodes) {
    const parent = textNode.parentNode
    if (!parent) continue
    const raw = textNode.nodeValue || ''
    RP_INLINE_TOKEN_RE.lastIndex = 0
    let match: RegExpExecArray | null
    let lastIdx = 0
    const inserted: Node[] = []
    let matchedAny = false

    while ((match = RP_INLINE_TOKEN_RE.exec(raw)) !== null) {
      const token = match[0]
      const styled = buildStyledNode(token)
      if (!styled) continue
      if (match.index > lastIdx) {
        inserted.push(document.createTextNode(raw.slice(lastIdx, match.index)))
      }
      inserted.push(styled)
      lastIdx = match.index + token.length
      matchedAny = true
    }

    if (!matchedAny) continue
    if (lastIdx < raw.length) {
      inserted.push(document.createTextNode(raw.slice(lastIdx)))
    }

    for (const node of inserted) {
      parent.insertBefore(node, textNode)
    }
    parent.removeChild(textNode)
    replacements.push({ original: textNode, inserted })
  }

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    root.classList.remove('tv3-rp-prose')
    for (let i = replacements.length - 1; i >= 0; i--) {
      const rec = replacements[i]!
      const first = rec.inserted.find((n) => n.parentNode !== null)
      const parent = first?.parentNode
      if (parent && first) {
        parent.insertBefore(rec.original, first)
      }
      for (const n of rec.inserted) {
        if (n.parentNode) n.parentNode.removeChild(n)
      }
    }
    replacements.length = 0
  }
}

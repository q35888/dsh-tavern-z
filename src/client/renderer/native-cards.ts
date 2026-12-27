/**
 * Safe DOM builders for native media, details, CoT, comment, fallback status cards, and quick options.
 * All host DOM is built strictly with `document.createElement` + `textContent` (zero raw innerHTML).
 */

import { parseSafeMediaElements } from '../../core/regex-engine'
import type { AssetImageDirective, EmbeddedImageDirective } from '../../core/semantic-tags'
import type { CardAssetEntry, CharacterCard, ParsedStatusFallback, StatusField } from '../../core/types'
import { tavernStore } from '../store'
import { attachSafeImageFallback } from './stage-backdrop'

export function renderSafeMedia(container: HTMLElement, html: string): boolean {
  const items = parseSafeMediaElements(html)
  if (items.length === 0) return false
  const box = document.createElement('div')
  box.className = 'tv3-media-box'
  for (const item of items) {
    const el = document.createElement(item.tag)
    el.className = 'tv3-media-el'
    if (item.tag === 'img') {
      ;(el as HTMLImageElement).referrerPolicy = 'no-referrer'
    }
    if (item.tag === 'video' || item.tag === 'audio') {
      ;(el as HTMLMediaElement).controls = true
      if (item.tag === 'video') {
        ;(el as HTMLVideoElement).playsInline = true
      }
    }
    el.src = item.src
    for (const [k, v] of Object.entries(item.attrs)) {
      if (typeof v === 'boolean') {
        if (v) el.setAttribute(k, '')
      } else {
        el.setAttribute(k, v)
      }
    }
    box.appendChild(el)
  }
  container.appendChild(box)
  return true
}

function stripHtmlSummaryBody(html: string): { title: string; body: string } {
  const summaryMatch = /<summary\b[^>]*>([\s\S]*?)<\/summary>/i.exec(html)
  const title = (summaryMatch?.[1] || '展开详情').replace(/<[^>]+>/g, '').trim() || '展开详情'
  const body = html
    .replace(/<details\b[^>]*>/gi, '')
    .replace(/<\/details>/gi, '')
    .replace(/<summary\b[^>]*>[\s\S]*?<\/summary>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { title, body }
}

export function renderSafeDetails(container: HTMLElement, html: string, customTitle?: string): boolean {
  const parsed = stripHtmlSummaryBody(html)
  if (!parsed.body) return false
  const details = document.createElement('details')
  details.className = 'tv3-details-native'
  const summary = document.createElement('summary')
  summary.textContent = customTitle || parsed.title
  const body = document.createElement('div')
  body.className = 'tv3-details-body'
  body.textContent = parsed.body
  details.appendChild(summary)
  details.appendChild(body)
  container.appendChild(details)
  return true
}

export function renderNativeDetailsCard(container: HTMLElement, title: string, rawBody: string): boolean {
  const bodyText = rawBody
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (!bodyText) return false
  const details = document.createElement('details')
  details.className = 'tv3-details-native'
  const summary = document.createElement('summary')
  summary.textContent = title || '展开详情'
  const body = document.createElement('div')
  body.className = 'tv3-details-body'
  body.textContent = bodyText
  details.appendChild(summary)
  details.appendChild(body)
  container.appendChild(details)
  return true
}

export function renderNativeCotCard(container: HTMLElement, title: string, bodyText: string): void {
  const details = document.createElement('details')
  details.className = 'tv3-cot-card'
  const summary = document.createElement('summary')
  summary.textContent = `${title}（${bodyText.length} 字）`
  const body = document.createElement('div')
  body.className = 'tv3-cot-body'
  body.textContent = bodyText
  details.appendChild(summary)
  details.appendChild(body)
  container.appendChild(details)
}

export function renderNativeCommentCard(container: HTMLElement, title: string, bodyText: string): void {
  const card = document.createElement('div')
  card.className = 'tv3-comment-card'
  const hd = document.createElement('div')
  hd.className = 'tv3-comment-title'
  hd.textContent = title
  const bd = document.createElement('div')
  bd.className = 'tv3-comment-body'
  bd.textContent = bodyText
  card.appendChild(hd)
  card.appendChild(bd)
  container.appendChild(card)
}

export function renderFallbackStatusCard(container: HTMLElement, fallback: ParsedStatusFallback): void {
  const details = document.createElement('details')
  details.className = 'tv3-status-card'
  details.open = fallback.source !== 'variables'

  const summary = document.createElement('summary')
  summary.textContent = `${fallback.title}（${fallback.fields.length} 项）`
  details.appendChild(summary)

  const body = document.createElement('div')
  body.className = 'tv3-status-body'

  let lastGroup: string | undefined
  for (const field of fallback.fields) {
    if (field.group && field.group !== lastGroup) {
      lastGroup = field.group
      const grp = document.createElement('div')
      grp.className = 'tv3-status-group'
      grp.textContent = field.group
      body.appendChild(grp)
    }
    const line = document.createElement('div')
    line.className = 'tv3-status-line'
    const k = document.createElement('span')
    k.className = 'tv3-status-k'
    k.textContent = `${field.key}：`
    const v = document.createElement('span')
    v.className = 'tv3-status-v'
    v.textContent = field.value
    line.appendChild(k)
    line.appendChild(v)
    body.appendChild(line)
  }

  details.appendChild(body)
  container.appendChild(details)
}

export function renderInteractiveOptions(container: HTMLElement, options: string[], sessionId: string): void {
  if (options.length === 0) return
  const box = document.createElement('div')
  box.className = 'tv3-options-box'

  const title = document.createElement('div')
  title.className = 'tv3-options-title'
  title.textContent = '快捷行动选项'
  box.appendChild(title)

  for (const opt of options) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'tv3-option-btn'
    btn.textContent = opt
    btn.addEventListener('click', () => {
      const result = tavernStore.deliverTextAndSend(opt, sessionId)
      if (result === 'sent') {
        tavernStore.toast('已发送选项，剧情继续', 'ok')
      } else if (result === 'filled') {
        tavernStore.toast('已将选项填入输入框，请点发送', 'info')
      } else {
        tavernStore.toast('未能写入输入框，请手动输入', 'err')
      }
    })
    box.appendChild(btn)
  }

  container.appendChild(box)
}

const EMOTION_ZH_MAP: Record<string, string> = {
  neutral: '平静',
  pride: '得意',
  joy: '开心',
  happy: '愉快',
  smile: '微笑',
  amusement: '有趣',
  admiration: '赞叹',
  caring: '关切',
  curiosity: '好奇',
  desire: '渴望',
  disappointment: '失望',
  disgust: '嫌弃',
  embarrassment: '害羞',
  blush: '脸红',
  fear: '害怕',
  grief: '悲伤',
  sadness: '难过',
  anger: '生气',
  angry: '生气',
  love: '倾慕',
  nervousness: '紧张',
  relief: '安心',
  smirk: '窃笑',
  surprise: '惊讶',
  worried: '担忧',
  horny: '动情',
}

export function formatEmotionLabel(raw: string): string {
  const cleaned = raw.trim().replace(/\.[^./]+$/, '')
  if (!cleaned) return ''
  const parts = cleaned.split('/').map((s) => s.trim()).filter(Boolean)
  if (parts.length >= 2) {
    const who = parts[0]!
    const emo = parts[parts.length - 1]!
    const zh = EMOTION_ZH_MAP[emo.toLowerCase()]
    return zh ? `${who} · ${zh}` : `${who} · ${emo}`
  }
  const zh = EMOTION_ZH_MAP[cleaned.toLowerCase()]
  return zh ?? cleaned
}

export function findMatchingCardAsset(
  assetName: string,
  assets: readonly CardAssetEntry[],
): CardAssetEntry | null {
  if (assets.length === 0) return null
  const target = assetName.trim().toLowerCase()
  const targetNoExt = target.replace(/\.[^./]+$/, '')
  const tail = targetNoExt.includes('/') ? targetNoExt.split('/').pop()! : targetNoExt

  for (const a of assets) {
    const n = a.name.trim().toLowerCase()
    const nNoExt = n.replace(/\.[^./]+$/, '')
    if (n === target || nNoExt === targetNoExt) return a
  }
  const targetFlat = targetNoExt.replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '')
  for (const a of assets) {
    const nNoExt = a.name.trim().toLowerCase().replace(/\.[^./]+$/, '')
    const nTail = nNoExt.includes('/') ? nNoExt.split('/').pop()! : nNoExt
    if (nTail === tail || nNoExt.replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '') === targetFlat) {
      return a
    }
  }
  return null
}

/**
 * 打开纯 DOM 大图灯箱（零 innerHTML，支持外链代理兜底与一键关闭）。
 */
export function openNativeImageLightbox(url: string, caption?: string): void {
  if (typeof document === 'undefined' || !document.body) return
  const overlay = document.createElement('div')
  overlay.className = 'tv3-illus-lightbox'
  overlay.dataset.tv3Trailer = '1'
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) overlay.remove()
  })

  const box = document.createElement('div')
  box.className = 'tv3-illus-lightbox-box'

  const img = document.createElement('img')
  img.className = 'tv3-illus-lightbox-img'
  img.alt = caption || '插图预览'
  attachSafeImageFallback(img, url)
  box.appendChild(img)

  const foot = document.createElement('div')
  foot.className = 'tv3-illus-lightbox-meta'
  foot.textContent = caption ? `${caption}（点击空白处关闭）` : '点击空白处关闭'
  box.appendChild(foot)

  overlay.appendChild(box)
  document.body.appendChild(overlay)
}

/**
 * 渲染角色对话头（小头像 + 角色名 + 可选情绪胶囊），零 innerHTML。
 */
export function renderCharacterHeaderBar(
  container: HTMLElement,
  card: Pick<CharacterCard, 'id' | 'name' | 'avatar'>,
  moodHints: readonly string[] = [],
  badgeLabel?: string,
): void {
  const bar = document.createElement('div')
  bar.className = 'tv3-char-header'

  if (card.avatar) {
    const img = document.createElement('img')
    img.className = 'tv3-char-header-avatar'
    attachSafeImageFallback(img, card.avatar)
    img.alt = card.name
    bar.appendChild(img)
  } else {
    const mono = document.createElement('span')
    mono.className = 'tv3-char-header-mono'
    mono.textContent = (card.name[0] || '角').toUpperCase()
    bar.appendChild(mono)
  }

  const nameEl = document.createElement('span')
  nameEl.className = 'tv3-char-header-name'
  nameEl.textContent = card.name
  bar.appendChild(nameEl)

  if (badgeLabel) {
    const tag = document.createElement('span')
    tag.className = 'tv3-char-mood-pill'
    tag.textContent = badgeLabel
    bar.appendChild(tag)
  }

  const uniqueMoods: string[] = []
  for (const m of moodHints) {
    const label = formatEmotionLabel(m)
    if (label && !uniqueMoods.includes(label)) {
      uniqueMoods.push(label)
      if (uniqueMoods.length >= 3) break
    }
  }
  for (const mood of uniqueMoods) {
    const pill = document.createElement('span')
    pill.className = 'tv3-char-mood-pill'
    pill.textContent = mood
    bar.appendChild(pill)
  }

  container.appendChild(bar)
}

/**
 * 渲染单行场景胶囊状态条（对应 `[Date: ... | Time: ...]` 或 `[LOCATION: ... // TIME: ...]`）。
 */
export function renderSceneHeaderBar(container: HTMLElement, fields: readonly StatusField[]): void {
  if (fields.length === 0) return
  const bar = document.createElement('div')
  bar.className = 'tv3-scene-bar'

  for (const f of fields) {
    const chip = document.createElement('span')
    chip.className = 'tv3-scene-chip'
    const k = document.createElement('span')
    k.className = 'tv3-scene-chip-k'
    k.textContent = f.key
    const v = document.createElement('span')
    v.className = 'tv3-scene-chip-v'
    v.textContent = f.value
    chip.appendChild(k)
    chip.appendChild(v)
    bar.appendChild(chip)
  }

  container.appendChild(bar)
}

/**
 * 按 `<img="名称">` 匹配角色卡真实立绘资产并渲染为表情立绘展架；返回成功匹配并渲染的数量。
 */
export function renderCardAssetImages(
  container: HTMLElement,
  directives: readonly AssetImageDirective[],
  assets: readonly CardAssetEntry[] | undefined,
): number {
  if (!directives.length || !assets?.length) return 0
  const matched: Array<{ asset: CardAssetEntry; label: string }> = []
  const seenUri = new Set<string>()

  for (const d of directives) {
    const hit = findMatchingCardAsset(d.assetName, assets)
    if (!hit || seenUri.has(hit.uri)) continue
    seenUri.add(hit.uri)
    matched.push({ asset: hit, label: formatEmotionLabel(d.assetName) || hit.name })
    if (matched.length >= 4) break
  }
  if (matched.length === 0) return 0

  const strip = document.createElement('div')
  strip.className = 'tv3-asset-strip'
  for (const item of matched) {
    const card = document.createElement('figure')
    card.className = 'tv3-asset-card'
    const img = document.createElement('img')
    img.className = 'tv3-asset-img'
    img.alt = item.label
    attachSafeImageFallback(img, item.asset.uri)
    img.addEventListener('click', () => openNativeImageLightbox(item.asset.uri, item.label))
    card.appendChild(img)
    if (item.label) {
      const cap = document.createElement('figcaption')
      cap.className = 'tv3-asset-caption'
      cap.textContent = item.label
      card.appendChild(cap)
    }
    strip.appendChild(card)
  }
  container.appendChild(strip)
  return matched.length
}

/**
 * 渲染正文中提取出的内嵌远程插图（如 Miri 开场白里的 `<p style="text-align: center;">![](https://cdn.imgchest.com/...)`），
 * 自动挂载防盗链与安全代理兜底，并支持点击放大。
 */
export function renderEmbeddedStoryImages(
  container: HTMLElement,
  directives: readonly EmbeddedImageDirective[],
): number {
  if (!directives.length) return 0
  const unique: EmbeddedImageDirective[] = []
  const seen = new Set<string>()
  for (const d of directives) {
    if (!d.url || seen.has(d.url)) continue
    seen.add(d.url)
    unique.push(d)
    if (unique.length >= 6) break
  }
  if (unique.length === 0) return 0

  const box = document.createElement('div')
  box.className = 'tv3-story-img-strip'
  for (const item of unique) {
    const wrap = document.createElement('figure')
    wrap.className = 'tv3-story-img-card'
    const img = document.createElement('img')
    img.className = 'tv3-story-img'
    img.alt = item.alt || '场景插图'
    attachSafeImageFallback(img, item.url)
    img.addEventListener('click', () => openNativeImageLightbox(item.url, item.alt || '场景插图'))
    wrap.appendChild(img)
    box.appendChild(wrap)
  }
  container.appendChild(box)
  return unique.length
}

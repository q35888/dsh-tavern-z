/**
 * Structured Greeting Parser for Multi-Greeting Character Cards (Chub / SillyTavern V2/V3).
 *
 * Extracts episode titles (`> ### Episode`, `### Title`, `[LOCATION: ... // TIME: ...]`),
 * subtitles, embedded scene images (`![](https://...)`, `<img src="...">`), clean preview snippets,
 * and language classification so the UI can present an episode picker & Chinese launch flow.
 */

import { parseBracketSceneHeader } from './status-fallback'
import type { StatusField } from './types'

export interface ParsedGreetingMeta {
  index: number
  title: string
  subtitle: string
  coverImage?: string
  images: string[]
  sceneFields: StatusField[]
  cleanSnippet: string
  isEnglish: boolean
}

const MD_IMG_RE = /!\[[^\]]*\]\((https?:\/\/[^\s)<>"]+|\/api\/tavern\/[^\s)<>"]+)\)/gi
const HTML_IMG_SRC_RE = /<img\b[^>]*\bsrc\s*=\s*(?:"(https?:\/\/[^"\s<>]+|\/api\/tavern\/[^"\s<>]+)"|'(https?:\/\/[^'\s<>]+|\/api\/tavern\/[^'\s<>]+)')[^>]*>/gi

/**
 * 提取文本中内嵌的合法图片链接（支持 Markdown `![](url)` 与标准 HTML `<img src="url">`）。
 */
export function extractEmbeddedImagesFromText(text: string): string[] {
  const source = String(text || '').replace(/```[\s\S]*?```/g, ' ')
  const out: string[] = []
  const seen = new Set<string>()
  const push = (raw: string | undefined) => {
    const url = (raw || '').trim()
    if (!url || seen.has(url)) return
    seen.add(url)
    out.push(url)
  }

  MD_IMG_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = MD_IMG_RE.exec(source)) !== null) {
    push(m[1])
  }
  HTML_IMG_SRC_RE.lastIndex = 0
  while ((m = HTML_IMG_SRC_RE.exec(source)) !== null) {
    push(m[1] || m[2])
  }
  return out
}

/**
 * 判断一段角色卡文本是否以英文（拉丁字符）为主。
 */
export function isPredominantlyEnglish(text: string): boolean {
  const cleaned = String(text || '')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\{\{[^}]+\}\}/g, ' ')
  const cjk = (cleaned.match(/[\u4e00-\u9fff\u3040-\u30ff]/g) || []).length
  const latin = (cleaned.match(/[A-Za-z]/g) || []).length
  if (latin < 24) return false
  return cjk / (cjk + latin) < 0.15
}

/**
 * 解析单段开场白的标题、副标题、场景头、配图与干净摘要。
 */
export function parseGreetingMeta(
  raw: string,
  index: number,
  macros?: { char?: string; user?: string },
): ParsedGreetingMeta {
  const charName = macros?.char?.trim() || '角色'
  const userName = macros?.user?.trim() || '你'
  const expanded = String(raw || '')
    .replace(/\{\{char\}\}/gi, charName)
    .replace(/\{\{user\}\}/gi, userName)
    .replace(/\r\n/g, '\n')

  const images = extractEmbeddedImagesFromText(expanded)
  const sceneHeader = parseBracketSceneHeader(expanded)
  const sceneFields = sceneHeader?.fields ?? []

  let title = ''
  let subtitle = ''

  const lines = expanded.split('\n').map((l) => l.trim()).filter(Boolean)

  // 1. 优先识别剧集引用标题：`> ### Episode` / `> ###Reunited` + 下一行 `> subtitle`
  const bqHead = lines[0] ? /^>\s*#{1,6}\s*(.+)$/.exec(lines[0]) : null
  if (bqHead?.[1]) {
    title = bqHead[1].replace(/[*_`~]/g, '').trim()
    if (lines[1] && /^>\s*(.+)$/.test(lines[1])) {
      subtitle = lines[1].replace(/^>\s*/, '').replace(/[*_`~]/g, '').trim()
    }
  } else {
    // 2. 普通 Markdown 标题：`### Episode`
    const mdHead = lines[0] ? /^#{1,6}\s*(.+)$/.exec(lines[0]) : null
    if (mdHead?.[1]) {
      title = mdHead[1].replace(/[*_`~]/g, '').trim()
    }
  }

  // 3. 若开头是场景状态头（如 `[LOCATION: DORM ROOM // TIME: LATE NIGHT]`）
  if (!title && sceneFields.length > 0) {
    const loc = sceneFields.find((f) => f.key === '地点')
    const time = sceneFields.find((f) => f.key === '时间')
    title = loc ? loc.value : sceneFields[0]!.value
    if (time) {
      subtitle = `${time.key}：${time.value}`
    } else if (sceneFields.length > 1) {
      subtitle = sceneFields
        .slice(1, 3)
        .map((f) => `${f.key}：${f.value}`)
        .join(' · ')
    }
  }

  if (!title) {
    title = index === 0 ? '主开场白' : `备用开场 #${index}`
  }

  // 清理摘要：去除 HTML 注释、未闭合 <p>、Markdown 图片、<img="...">、引用标题行与分隔线
  let body = expanded
  if (sceneHeader) {
    body = body.replace(sceneHeader.rawLine, '')
  }
  body = body
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<p\b[^>]*>\s*!\[[^\]]*\]\([^)]+\)\s*(?:<\/p>)?/gi, ' ')
    .replace(/!\[[^\]]*\]\([^)]+\)/gi, ' ')
    .replace(/<img\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)\s*\/?>/gi, ' ')
    .replace(/<\/?(?:p|div|span|br|hr|center|font|b|i|u)\b[^>]*>/gi, ' ')
    .replace(/^>\s*#{1,6}\s*.+$/gm, '')
    .replace(/^>\s*.+$/gm, (line) => (subtitle && line.includes(subtitle) ? '' : line.replace(/^>\s*/, '')))
    .replace(/^[-─═_*]{3,}\s*$/gm, '')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()

  const cleanSnippet = body.slice(0, 180)
  return {
    index,
    title,
    subtitle,
    ...(images[0] ? { coverImage: images[0] } : {}),
    images,
    sceneFields,
    cleanSnippet,
    isEnglish: isPredominantlyEnglish(expanded),
  }
}

/**
 * 构造干净的单行中文开局触发语（具体开场白剧情由系统提示词随当前选定 greetingIndex 注入，
 * 避免在用户的第一条消息气泡里堆出上千字英文源码）。
 */
export function buildChineseOpeningTrigger(meta: ParsedGreetingMeta, charName: string): string {
  const actLabel = meta.title && meta.title !== '主开场白' ? `「${meta.title}」` : `第 ${meta.index + 1} 幕`
  const sub = meta.subtitle ? `（${meta.subtitle}）` : ''
  return `开始剧情：${charName} · ${actLabel}${sub}。请忠实依据当前选定的开场白设定，直接用自然流畅的简体中文演绎这一幕并展开互动。`
}

/**
 * Unified SillyTavern Character Card Parser (PNG + JSON v1/v2/v3).
 *
 * Fixes historical asymmetry between dsh-tavern and dsh-muv-table:
 *  - Supports ALL 3 PNG text chunks: tEXt, zTXt (compressed), AND iTXt (uncompressed & compressed)
 *  - Prefers `ccv3`, falls back to `chara`
 *  - Preserves `extensions.regex_scripts` verbatim (zero macro stripping!)
 *  - Extracts `extensions.tavern_helper.scripts` metadata (handling both object & array shapes)
 *  - Merges `alternate_greetings` + `alternates` + `alternateGreetings` without dropping any variants
 *  - Extracts `character_book` into a linked Worldbook and extracts initial MVU/ERA variables
 */

import type {
  CardAssetEntry,
  CardImportInspection,
  CharacterCard,
  HelperScriptMeta,
  RegexRule,
  Worldbook,
} from './types'
import { importWorldbookJson } from './worldbook'
import { extractCardInitvar } from './var-engine'
import { extractEmbeddedImagesFromText } from './greeting-parser'

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10]
const ZIP_LOCAL_SIG = 0x04034b50

export type InflateFn = (compressed: Uint8Array) => Uint8Array

function readUInt32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset]! << 24) | (buf[offset + 1]! << 16) | (buf[offset + 2]! << 8) | buf[offset + 3]!) >>> 0
  )
}

function readUInt16LE(buf: Uint8Array, offset: number): number {
  return (buf[offset]! | (buf[offset + 1]! << 8)) >>> 0
}

function readUInt32LE(buf: Uint8Array, offset: number): number {
  return (buf[offset]! | (buf[offset + 1]! << 8) | (buf[offset + 2]! << 16) | (buf[offset + 3]! << 24)) >>> 0
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}

function decodeLatin1(bytes: Uint8Array): string {
  if (bytes.length === 0) return ''
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1')
  }
  if (typeof TextDecoder !== 'undefined') {
    try {
      return new TextDecoder('latin1').decode(bytes)
    } catch {
      // Fall through to chunked String.fromCharCode
    }
  }
  const chunks: string[] = []
  const CHUNK = 32768
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK, bytes.length))
    chunks.push(String.fromCharCode(...slice))
  }
  return chunks.join('')
}

function decodeBase64Utf8(b64: string): string {
  const cleaned = b64.replace(/\s+/g, '')
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(cleaned, 'base64').toString('utf8')
  }
  const bin = atob(cleaned)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return decodeUtf8(bytes)
}

export function isPngBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false
  }
  return true
}

export function isZipBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && readUInt32LE(bytes, 0) === ZIP_LOCAL_SIG
}

export interface ResolvedChubCardUrl {
  author: string
  slug: string
  pageUrl: string
  pngUrl: string
  avatarUrl: string
  apiUrl: string
}

/**
 * 识别 chub.ai / characterhub.org 角色详情页链接，转为可直接下载的 V2 PNG 卡片链接与元信息接口。
 */
export function resolveChubCardUrl(rawUrl: string): ResolvedChubCardUrl | null {
  let u: URL
  try {
    u = new URL(rawUrl)
  } catch {
    return null
  }
  const host = u.hostname.toLowerCase()
  if (
    host !== 'chub.ai' &&
    host !== 'www.chub.ai' &&
    host !== 'venus.chub.ai' &&
    host !== 'characterhub.org' &&
    host !== 'www.characterhub.org'
  ) {
    return null
  }
  const parts = u.pathname.split('/').filter(Boolean)
  if (parts.length < 3 || parts[0]?.toLowerCase() !== 'characters') return null
  const author = decodeURIComponent(parts[1]!).trim()
  const slug = decodeURIComponent(parts[2]!).trim()
  if (!author || !slug || author.includes('..') || slug.includes('..')) return null
  const encAuthor = encodeURIComponent(author)
  const encSlug = encodeURIComponent(slug)
  return {
    author,
    slug,
    pageUrl: `https://chub.ai/characters/${encAuthor}/${encSlug}`,
    pngUrl: `https://avatars.charhub.io/avatars/${encAuthor}/${encSlug}/chara_card_v2.png`,
    avatarUrl: `https://avatars.charhub.io/avatars/${encAuthor}/${encSlug}/avatar.webp`,
    apiUrl: `https://gateway.chub.ai/api/characters/${encAuthor}/${encSlug}?full=true`,
  }
}

export interface CharxEmbeddedFile {
  /** ZIP 内原始路径（已做正斜杠归一化） */
  entryPath: string
  /** 去掉路径与扩展名后的逻辑名 */
  name: string
  ext: string
  bytes: Uint8Array
}

export interface ExtractedCharxPackage {
  rawCard: Record<string, unknown>
  embeddedFiles: CharxEmbeddedFile[]
}

/**
 * 零依赖解析 .charx (ZIP) 角色卡包：通过中央目录提取 card.json 及内嵌图片资产。
 */
export function extractCharxPackage(bytes: Uint8Array, inflateRawFn: InflateFn): ExtractedCharxPackage {
  if (!isZipBytes(bytes)) {
    throw new Error('不是有效的 .charx / ZIP 角色卡包')
  }
  const maxSearch = Math.min(bytes.length, 65557)
  let eocdOffset = -1
  for (let i = bytes.length - 22; i >= bytes.length - maxSearch && i >= 0; i--) {
    if (readUInt32LE(bytes, i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) {
    throw new Error('.charx 文件损坏（缺少 ZIP 中央目录尾）')
  }
  const entryCount = readUInt16LE(bytes, eocdOffset + 10)
  const cdOffset = readUInt32LE(bytes, eocdOffset + 16)
  let pos = cdOffset
  let rawCard: Record<string, unknown> | null = null
  const embeddedFiles: CharxEmbeddedFile[] = []

  for (let idx = 0; idx < entryCount && pos + 46 <= bytes.length; idx++) {
    if (readUInt32LE(bytes, pos) !== 0x02014b50) break
    const method = readUInt16LE(bytes, pos + 10)
    const compSize = readUInt32LE(bytes, pos + 20)
    const nameLen = readUInt16LE(bytes, pos + 28)
    const extraLen = readUInt16LE(bytes, pos + 30)
    const commentLen = readUInt16LE(bytes, pos + 32)
    const localHeaderOffset = readUInt32LE(bytes, pos + 42)
    const entryPath = decodeUtf8(bytes.subarray(pos + 46, pos + 46 + nameLen)).replace(/\\/g, '/')
    pos += 46 + nameLen + extraLen + commentLen

    if (!entryPath || entryPath.endsWith('/') || entryPath.includes('..')) continue
    if (localHeaderOffset + 30 > bytes.length || readUInt32LE(bytes, localHeaderOffset) !== ZIP_LOCAL_SIG) {
      continue
    }
    const lhNameLen = readUInt16LE(bytes, localHeaderOffset + 26)
    const lhExtraLen = readUInt16LE(bytes, localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen
    const dataEnd = dataStart + compSize
    if (dataEnd > bytes.length) continue
    const slice = bytes.subarray(dataStart, dataEnd)
    let content: Uint8Array
    if (method === 0) {
      content = slice
    } else if (method === 8) {
      content = inflateRawFn(slice)
    } else {
      continue
    }

    if (entryPath.toLowerCase() === 'card.json') {
      const parsed: unknown = JSON.parse(decodeUtf8(content))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rawCard = parsed as Record<string, unknown>
      }
      continue
    }

    const extMatch = /\.([a-z0-9]+)$/i.exec(entryPath)
    const ext = (extMatch?.[1] || '').toLowerCase()
    if (['png', 'webp', 'jpg', 'jpeg', 'gif', 'avif'].includes(ext)) {
      const base = entryPath.replace(/^assets\/(?:[^/]+\/)?/i, '').replace(/\.[^.]+$/, '')
      embeddedFiles.push({
        entryPath,
        name: base || entryPath,
        ext: ext === 'jpeg' ? 'jpg' : ext,
        bytes: content,
      })
    }
  }

  if (!rawCard) {
    throw new Error('.charx 文件中未找到 card.json')
  }
  return { rawCard, embeddedFiles }
}
/**
 * Extract raw SillyTavern JSON object from a PNG file buffer.
 * Supports tEXt, zTXt (requires inflateFn), and iTXt (uncompressed or compressed).
 */
export function extractPngCardJson(bytes: Uint8Array, inflateFn?: InflateFn): Record<string, unknown> {
  if (!isPngBytes(bytes)) {
    throw new Error('不是有效的 PNG 文件（文件头校验失败）')
  }

  const found = new Map<string, string>()
  let offset = 8

  while (offset + 8 <= bytes.length) {
    const length = readUInt32BE(bytes, offset)
    const type = decodeLatin1(bytes.subarray(offset + 4, offset + 8))
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd > bytes.length) break

    const chunk = bytes.subarray(dataStart, dataEnd)

    if (type === 'tEXt') {
      const nul = chunk.indexOf(0)
      if (nul > 0) {
        const keyword = decodeLatin1(chunk.subarray(0, nul)).toLowerCase()
        if (keyword === 'chara' || keyword === 'ccv3') {
          found.set(keyword, decodeLatin1(chunk.subarray(nul + 1)))
        }
      }
    } else if (type === 'zTXt' && inflateFn) {
      const nul = chunk.indexOf(0)
      if (nul > 0 && nul + 2 <= chunk.length) {
        const keyword = decodeLatin1(chunk.subarray(0, nul)).toLowerCase()
        if (keyword === 'chara' || keyword === 'ccv3') {
          try {
            const inflated = inflateFn(chunk.subarray(nul + 2))
            found.set(keyword, decodeUtf8(inflated))
          } catch {
            // Skip malformed zTXt chunk
          }
        }
      }
    } else if (type === 'iTXt') {
      const nul1 = chunk.indexOf(0)
      if (nul1 > 0 && nul1 + 3 <= chunk.length) {
        const keyword = decodeLatin1(chunk.subarray(0, nul1)).toLowerCase()
        if (keyword === 'chara' || keyword === 'ccv3') {
          const compressionFlag = chunk[nul1 + 1]
          let pos = nul1 + 3 // skip compressionFlag + compressionMethod
          const nul2 = chunk.indexOf(0, pos) // end of languageTag
          if (nul2 >= 0) {
            pos = nul2 + 1
            const nul3 = chunk.indexOf(0, pos) // end of translatedKeyword
            if (nul3 >= 0) {
              const payloadBytes = chunk.subarray(nul3 + 1)
              if (compressionFlag === 0) {
                found.set(keyword, decodeUtf8(payloadBytes))
              } else if (compressionFlag === 1 && inflateFn) {
                try {
                  found.set(keyword, decodeUtf8(inflateFn(payloadBytes)))
                } catch {
                  // Skip malformed compressed iTXt
                }
              }
            }
          }
        }
      }
    } else if (type === 'IEND') {
      break
    }

    offset = dataEnd + 4 // skip CRC
  }

  const rawPayload = found.get('ccv3') ?? found.get('chara')
  if (!rawPayload) {
    throw new Error('PNG 图片中未包含 SillyTavern 角色卡数据（缺少 chara / ccv3 元数据块；请上传原始 PNG 而非截图/JPG）')
  }

  // Payload is usually base64-encoded UTF-8 JSON, occasionally raw JSON
  const trimmed = rawPayload.trim()
  let jsonText = trimmed
  if (!trimmed.startsWith('{')) {
    jsonText = decodeBase64Utf8(trimmed)
  }

  const parsed = JSON.parse(jsonText)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('角色卡 JSON 格式无效')
  }
  return parsed as Record<string, unknown>
}

function classifyHelperFramework(name: string, content: string): HelperScriptMeta['framework'] {
  const combined = `${name}\n${content}`
  if (/MagVarUpdate|mvu_zod|\bMvu\b/i.test(combined)) return 'mvu'
  if (/ERA变量|era:writeDone|VariableInsert/i.test(combined)) return 'era'
  if (/export\s+const\s+Schema\s*=\s*z\.object/i.test(combined)) return 'schema'
  return 'custom'
}

function extractHelperScripts(extensions: Record<string, unknown>): HelperScriptMeta[] {
  const th = extensions.tavern_helper
  if (!th) return []

  // Handle both object `{ scripts: [...] }` and array `[...]` shapes
  let rawScripts: unknown[] = []
  if (Array.isArray(th)) {
    for (const item of th) {
      if (item && typeof item === 'object' && Array.isArray((item as Record<string, unknown>).scripts)) {
        rawScripts.push(...((item as Record<string, unknown>).scripts as unknown[]))
      } else if (item && typeof item === 'object' && 'content' in item) {
        rawScripts.push(item)
      }
    }
  } else if (typeof th === 'object') {
    const obj = th as Record<string, unknown>
    if (Array.isArray(obj.scripts)) rawScripts = obj.scripts
  }

  const out: HelperScriptMeta[] = []
  rawScripts.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return
    const rec = item as Record<string, unknown>
    const name = String(rec.name || `脚本 ${idx + 1}`).trim()
    const content = typeof rec.content === 'string' ? rec.content : ''
    const framework = classifyHelperFramework(name, content)
    // Avoid bloating cards.json with 150 KB+ bundled webpack blobs when built-in engine handles them
    const keepContent = content.length <= 24000 && framework !== 'era'
    out.push({
      id: String(rec.id || `hs-${idx + 1}`),
      name,
      enabled: rec.enabled !== false,
      framework,
      content: keepContent ? content : undefined,
      data: rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data)
        ? (rec.data as Record<string, unknown>)
        : undefined,
    })
  })
  return out
}

export function parseStRegexScripts(
  rawList: unknown,
  scope: 'card' | 'preset' = 'card',
  idPrefix = 'card-rx',
): RegexRule[] {
  if (!Array.isArray(rawList)) return []
  const out: RegexRule[] = []
  rawList.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return
    const r = item as Record<string, unknown>
    const findRegex = typeof r.findRegex === 'string' ? r.findRegex : ''
    if (!findRegex.trim()) return
    const placement = Array.isArray(r.placement)
      ? r.placement.map(Number).filter((n) => n === 1 || n === 2)
      : [2]
    const subNum = Number(r.substituteRegex)
    out.push({
      id: String(r.id || `${idPrefix}-${idx + 1}`),
      name: String(r.scriptName || r.name || `${scope === 'preset' ? '预设' : '卡'}正则 ${idx + 1}`).trim(),
      findRegex,
      replaceString: typeof r.replaceString === 'string' ? r.replaceString : '',
      trimStrings: Array.isArray(r.trimStrings) ? r.trimStrings.map(String) : undefined,
      placement: placement.length > 0 ? placement : [2],
      disabled: r.disabled === true,
      markdownOnly: r.markdownOnly === true,
      promptOnly: r.promptOnly === true,
      minDepth: typeof r.minDepth === 'number' ? r.minDepth : null,
      maxDepth: typeof r.maxDepth === 'number' ? r.maxDepth : null,
      ...(Number.isFinite(subNum) && (subNum === 0 || subNum === 1 || subNum === 2)
        ? { substituteRegex: subNum }
        : {}),
      scope,
    })
  })
  return out
}

function extractRegexScripts(extensions: Record<string, unknown>): RegexRule[] {
  const raw = extensions.regex_scripts ?? extensions.regexScripts
  return parseStRegexScripts(raw, 'card', 'card-rx')
}

function isSafeAssetUri(uri: string): boolean {
  const s = uri.trim()
  if (!s) return false
  if (/^https?:\/\//i.test(s)) return true
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,/i.test(s)) return true
  if (s.startsWith('/api/tavern/cards/')) return true
  return false
}

/**
 * 提取 CCv3 data.assets、RisuAI additionalAssets、Chub expressions 中可渲染的图片资产元数据。
 */
function extractCardAssets(
  data: Record<string, unknown>,
  extensions: Record<string, unknown>,
): CardAssetEntry[] {
  const out: CardAssetEntry[] = []
  const seen = new Set<string>()
  const pushAsset = (nameRaw: unknown, uriRaw: unknown, typeRaw?: unknown, extRaw?: unknown) => {
    const name = String(nameRaw ?? '').trim()
    const uri = String(uriRaw ?? '').trim()
    if (!name || !uri) return
    if (!isSafeAssetUri(uri)) return
    const key = name.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    const type = typeof typeRaw === 'string' && typeRaw.trim() ? typeRaw.trim() : undefined
    const ext = typeof extRaw === 'string' && extRaw.trim() ? extRaw.trim().toLowerCase() : undefined
    out.push({ name, uri, ...(type ? { type } : {}), ...(ext ? { ext } : {}) })
  }

  if (Array.isArray(data.assets)) {
    for (const item of data.assets) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      if (rec.uri === 'ccdefault:') continue
      pushAsset(rec.name, rec.uri, rec.type, rec.ext)
    }
  }

  const risuai = extensions.risuai
  if (risuai && typeof risuai === 'object' && !Array.isArray(risuai)) {
    const add = (risuai as Record<string, unknown>).additionalAssets
    if (Array.isArray(add)) {
      for (const item of add) {
        if (Array.isArray(item) && item.length >= 2) {
          pushAsset(item[0], item[1], 'emotion', item[2])
        }
      }
    }
  }

  const chub = extensions.chub
  if (chub && typeof chub === 'object' && !Array.isArray(chub)) {
    const rec = chub as Record<string, unknown>
    for (const mapField of [rec.expressions, rec.alt_expressions]) {
      if (mapField && typeof mapField === 'object' && !Array.isArray(mapField)) {
        for (const [k, v] of Object.entries(mapField as Record<string, unknown>)) {
          if (typeof v === 'string') {
            pushAsset(k, v, 'emotion')
          }
        }
      }
    }
  }

  return out
}
function collectAlternateGreetings(data: Record<string, unknown>, firstMessage: string): string[] {
  const merged: string[] = []
  for (const field of ['alternate_greetings', 'alternates', 'alternateGreetings']) {
    const arr = data[field]
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (typeof item === 'string' && item.trim()) merged.push(item)
      }
    }
  }
  const seen = new Set<string>()
  if (firstMessage.trim()) seen.add(firstMessage.trim())
  const out: string[] = []
  for (const g of merged) {
    const key = g.trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(g)
  }
  return out
}

/**
 * Inspect & normalize a raw ST JSON card into a v3 CharacterCard + optional embedded Worldbook.
 * Pure function — safe to run for pre-import compatibility preview before persisting.
 */
export function inspectAndParseCard(
  raw: Record<string, unknown>,
  opts: { avatarDataUrl?: string; fallbackName?: string } = {},
): CardImportInspection {
  const data =
    raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)
      ? (raw.data as Record<string, unknown>)
      : raw

  const extensions =
    data.extensions && typeof data.extensions === 'object' && !Array.isArray(data.extensions)
      ? (data.extensions as Record<string, unknown>)
      : {}

  const now = Date.now()
  const cardId = `card-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const name = String(data.name || raw.name || opts.fallbackName || '未命名角色').trim()
  const firstMessage = String(data.first_mes || data.firstMessage || '')
  const alternateGreetings = collectAlternateGreetings(data, firstMessage)
  const regexScripts = extractRegexScripts(extensions)
  const helperScripts = extractHelperScripts(extensions)
  const initvarData = extractCardInitvar(raw)
  const assets = extractCardAssets(data, extensions)
  const chubExt =
    extensions.chub && typeof extensions.chub === 'object' && !Array.isArray(extensions.chub)
      ? (extensions.chub as Record<string, unknown>)
      : null
  const rawBg = typeof chubExt?.background_image === 'string' ? chubExt.background_image.trim() : ''
  const backgroundImage = rawBg && isSafeAssetUri(rawBg) ? rawBg : undefined

  // 自动收集开场白中内嵌的场景图（如 Miri 20 个开场白中的 imgchest 配图），归入卡片画廊
  const greetingGallery: CardAssetEntry[] = []
  const seenGal = new Set<string>()
  const allGreetings = [firstMessage, ...alternateGreetings]
  for (let i = 0; i < allGreetings.length; i++) {
    const imgs = extractEmbeddedImagesFromText(allGreetings[i] || '')
    for (let j = 0; j < imgs.length; j++) {
      const u = imgs[j]!
      if (!isSafeAssetUri(u) || seenGal.has(u)) continue
      seenGal.add(u)
      greetingGallery.push({
        name: imgs.length > 1 ? `开场 #${i + 1}-${j + 1}` : `开场 #${i + 1}`,
        uri: u,
        type: 'greeting',
      })
    }
  }

  let embeddedWorldbook: Worldbook | null = null
  if (data.character_book && typeof data.character_book === 'object') {
    const books = importWorldbookJson(data.character_book, {
      fallbackName: `${name} · 内嵌世界书`,
      source: 'embedded',
      sourceCardId: cardId,
      idPrefix: `wb-emb-${cardId}`,
    })
    embeddedWorldbook = books[0] ?? null
  }

  const hasHtmlStatusBar = regexScripts.some(
    (r) => !r.disabled && /<!doctype\s+html|<html\b|<style\b|<div\b/i.test(r.replaceString),
  )
  const totalGreetings = (firstMessage.trim() ? 1 : 0) + alternateGreetings.length

  const warnings: string[] = []
  const customHelpers = helperScripts.filter((s) => s.framework === 'custom' && s.enabled)
  if (customHelpers.length > 0) {
    warnings.push(
      `检测到 ${customHelpers.length} 个作者自定义扩展脚本（${customHelpers.map((s) => s.name).join('、')}）；内置引擎已自动替代 MVU/ERA 变量系统，自定义扩展将按安全沙盒隔离。`,
    )
  }
  if (!firstMessage.trim() && alternateGreetings.length === 0) {
    warnings.push('该角色卡未包含开场白。')
  }

  const compatSummary: CharacterCard['compatSummary'] = {
    hasHtmlStatusBar,
    hasVariables: initvarData !== null && Object.keys(initvarData).length > 0,
    regexCount: regexScripts.length,
    worldbookEntries: embeddedWorldbook ? embeddedWorldbook.entries.length : 0,
    greetingCount: totalGreetings,
    helperScriptCount: helperScripts.length,
    ...(assets.length > 0 ? { assetCount: assets.length } : {}),
    ...(greetingGallery.length > 0 ? { galleryCount: greetingGallery.length } : {}),
  }

  const card: CharacterCard = {
    id: cardId,
    name,
    creator: typeof data.creator === 'string' && data.creator.trim() ? data.creator.trim() : undefined,
    tags: Array.isArray(data.tags) ? data.tags.map((t) => String(t).trim()).filter(Boolean) : [],
    description: String(data.description || ''),
    personality: String(data.personality || ''),
    scenario: String(data.scenario || ''),
    firstMessage,
    alternateGreetings,
    systemPrompt: typeof data.system_prompt === 'string' && data.system_prompt.trim() ? data.system_prompt : undefined,
    postHistoryInstructions:
      typeof data.post_history_instructions === 'string' && data.post_history_instructions.trim()
        ? data.post_history_instructions
        : undefined,
    avatar: opts.avatarDataUrl,
    ...(backgroundImage ? { backgroundImage } : {}),
    ...(assets.length > 0 ? { assets } : {}),
    ...(greetingGallery.length > 0 ? { gallery: greetingGallery } : {}),
    regexScripts,
    helperScripts,
    initvarData,
    embeddedWorldbookId: embeddedWorldbook?.id,
    compatSummary,
    updatedAt: now,
  }

  return {
    card,
    embeddedWorldbook,
    warnings,
    summary: compatSummary,
  }
}

/**
 * Return the ordered list of all greetings for a card (firstMessage followed by alternates).
 */
export function getCardGreetings(card: CharacterCard | null | undefined): string[] {
  if (!card) return []
  const list: string[] = []
  if (card.firstMessage && card.firstMessage.trim()) list.push(card.firstMessage)
  for (const alt of card.alternateGreetings || []) {
    if (alt && alt.trim()) list.push(alt)
  }
  return list
}

/**
 * Export a v3 CharacterCard to standard SillyTavern V2 JSON format.
 */
export function exportCardAsStV2(card: CharacterCard, embeddedWorldbook?: Worldbook | null): Record<string, unknown> {
  return {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: card.name,
      creator: card.creator ?? '',
      tags: card.tags,
      description: card.description,
      personality: card.personality,
      scenario: card.scenario,
      first_mes: card.firstMessage,
      alternate_greetings: card.alternateGreetings,
      system_prompt: card.systemPrompt ?? '',
      post_history_instructions: card.postHistoryInstructions ?? '',
      character_book: embeddedWorldbook
        ? {
            name: embeddedWorldbook.name,
            entries: embeddedWorldbook.entries.map((e, i) => ({
              id: i,
              keys: e.keys,
              secondary_keys: e.secondaryKeys ?? [],
              comment: e.name,
              content: e.content,
              constant: e.constant,
              selective: e.selective ?? false,
              insertion_order: e.order,
              enabled: e.enabled,
            })),
          }
        : undefined,
      extensions: {
        regex_scripts: card.regexScripts.map((r) => ({
          id: r.id,
          scriptName: r.name,
          findRegex: r.findRegex,
          replaceString: r.replaceString,
          trimStrings: r.trimStrings ?? [],
          placement: r.placement,
          disabled: r.disabled === true,
          markdownOnly: r.markdownOnly === true,
          promptOnly: r.promptOnly === true,
          minDepth: r.minDepth ?? null,
          maxDepth: r.maxDepth ?? null,
        })),
      },
    },
  }
}

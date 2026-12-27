/**
 * Layer 3 — Library CRUD & Import/Export HTTP routes (`/api/tavern/{cards,worldbooks,presets,personas,regex}/*`).
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { inflateRawSync, inflateSync } from 'node:zlib'
import {
  applyRegexRules,
  convertStPreset,
  exportCardAsStV2,
  exportWorldbookAsSt,
  extractCharxPackage,
  extractPngCardJson,
  importWorldbookJson,
  inspectAndParseCard,
  isPngBytes,
  isZipBytes,
  resolveChubCardUrl,
  type CardAssetEntry,
  type CardImportRequest,
  type CardImportResponse,
  type CardImportUrlRequest,
  type CharacterCard,
  type CharxEmbeddedFile,
  type PlayerPersona,
  type RegexRule,
  type Worldbook,
  type WorldbookEntry,
  type WorldbookEntryPatchResponse,
  type WorldbookMetaPatch,
  type WorldbookMetaResponse,
  type WritingPreset,
} from '../../core/index'
import {
  RemoteSizeLimitError,
  RemoteUrlBlockedError,
  ensureDir,
  fetchBufferWithSystemProxy,
  isBlockedPrivateHost,
} from '../../storage/index'
import { resolveEffectiveBinding, resolveSessionResources } from '../session-resolver'
import {
  HttpError,
  MAX_AVATAR_BYTES,
  MAX_BODY_CARD_IMPORT,
  MAX_BODY_DEFAULT,
  decodeSegment,
  parseImportJson,
  readJsonBody,
  sendJson,
  sendOk,
  validateIdParam,
  type RouteDeps,
} from './http-utils'

const MAX_REMOTE_CARD_BYTES = 35 * 1024 * 1024 // 35 MB remote PNG/JSON download cap
const MAX_EMBEDDED_ASSET_FILES = 256
const MAX_SINGLE_ASSET_BYTES = 8 * 1024 * 1024
const MAX_CHUB_GALLERY_ITEMS = 40
const MAX_CHUB_RELATED_LOREBOOKS = 3

const CHUB_BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const CHUB_API_HEADERS: Record<string, string> = {
  Origin: 'https://chub.ai',
  Referer: 'https://chub.ai/',
}

/**
 * 请求 Chub Gateway JSON 接口；当 Cloudflare/WAF 对 Node OpenSSL 指纹返回 403 时，
 * 安全回退到无 shell 参数数组的系统 curl（仅限已校验为 https://gateway.chub.ai/ 的只读 GET）。
 */
async function fetchChubJson(url: string, maxBytes: number): Promise<Record<string, unknown> | null> {
  let res
  try {
    res = await fetchBufferWithSystemProxy(url, {
      maxBytes,
      timeoutMs: 15_000,
      userAgent: CHUB_BROWSER_UA,
      accept: 'application/json,text/plain,*/*;q=0.8',
      extraHeaders: CHUB_API_HEADERS,
    })
    if (res.status >= 200 && res.status < 300 && res.buffer.length > 0) {
      const parsed: unknown = JSON.parse(res.buffer.toString('utf8'))
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
    }
  } catch {
    // 继续尝试 curl 回退
  }

  if (!/^https:\/\/gateway\.chub\.ai\/api\//i.test(url)) return null
  return await new Promise<Record<string, unknown> | null>((resolve) => {
    execFile(
      'curl',
      [
        '-sS',
        '-f',
        '--max-time',
        '15',
        '-H',
        `User-Agent: ${CHUB_BROWSER_UA}`,
        '-H',
        'Accept: application/json, text/plain, */*',
        '-H',
        'Origin: https://chub.ai',
        '-H',
        'Referer: https://chub.ai/',
        url,
      ],
      { maxBuffer: maxBytes },
      (err, stdout) => {
        if (err || !stdout) return resolve(null)
        try {
          const parsed: unknown = JSON.parse(stdout)
          resolve(
            parsed && typeof parsed === 'object' && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : null,
          )
        } catch {
          resolve(null)
        }
      },
    )
  })
}

interface ChubRemoteEnrichment {
  sourceUrl: string
  tagline?: string
  avatarDataUrl?: string
  gallery: CardAssetEntry[]
  relatedLorebooks: Worldbook[]
}

async function fetchChubEnrichment(
  chub: NonNullable<ReturnType<typeof resolveChubCardUrl>>,
): Promise<ChubRemoteEnrichment> {
  const result: ChubRemoteEnrichment = {
    sourceUrl: chub.pageUrl,
    gallery: [],
    relatedLorebooks: [],
  }

  // 并行拉取轻量 avatar.webp 与 Chub 角色元信息 API
  const [avatarSettled, apiJson] = await Promise.all([
    fetchBufferWithSystemProxy(chub.avatarUrl, {
      maxBytes: MAX_AVATAR_BYTES,
      timeoutMs: 12_000,
      userAgent: CHUB_BROWSER_UA,
      accept: 'image/webp,image/png,*/*;q=0.8',
    }).catch(() => null),
    fetchChubJson(chub.apiUrl, 20 * 1024 * 1024),
  ])

  if (
    avatarSettled &&
    avatarSettled.status >= 200 &&
    avatarSettled.status < 300 &&
    avatarSettled.buffer.length > 0
  ) {
    const ct = avatarSettled.contentType
    const mime = ct.includes('png') ? 'image/png' : ct.includes('jpeg') ? 'image/jpeg' : 'image/webp'
    result.avatarDataUrl = `data:${mime};base64,${avatarSettled.buffer.toString('base64')}`
  }

  if (!apiJson) return result
  const rawNode = apiJson.node && typeof apiJson.node === 'object' ? apiJson.node : apiJson
  const node =
    rawNode && typeof rawNode === 'object' && !Array.isArray(rawNode)
      ? (rawNode as Record<string, unknown>)
      : null
  if (!node) return result

  if (typeof node.tagline === 'string' && node.tagline.trim()) {
    result.tagline = node.tagline.trim().slice(0, 600)
  }

  const projectId = typeof node.id === 'number' && Number.isFinite(node.id) && node.id > 0 ? node.id : null
  const hasGallery = node.hasGallery === true && projectId !== null
  const relatedIds = Array.isArray(node.related_lorebooks)
    ? node.related_lorebooks
        .map((v) => Number(v))
        .filter((n) => Number.isInteger(n) && n > 0)
        .slice(0, MAX_CHUB_RELATED_LOREBOOKS)
    : []

  const subTasks: Array<Promise<void>> = []

  // 拉取官方画廊图集（如 Miri 24 张、Miyu 5 张）
  if (hasGallery && projectId !== null) {
    subTasks.push(
      (async () => {
        try {
          const gJson = await fetchChubJson(
            `https://gateway.chub.ai/api/gallery/project/${projectId}`,
            2 * 1024 * 1024,
          )
          if (gJson) {
            const nodes = Array.isArray(gJson.nodes) ? gJson.nodes : []
            const seen = new Set<string>()
            for (let i = 0; i < nodes.length && result.gallery.length < MAX_CHUB_GALLERY_ITEMS; i++) {
              const item = nodes[i] as Record<string, unknown> | null
              const imgUrl = typeof item?.primary_image_path === 'string' ? item.primary_image_path.trim() : ''
              if (!imgUrl || !/^https?:\/\//i.test(imgUrl) || seen.has(imgUrl)) continue
              seen.add(imgUrl)
              const itemName =
                typeof item?.name === 'string' && item.name.trim()
                  ? item.name.trim()
                  : `官方画廊 #${result.gallery.length + 1}`
              result.gallery.push({
                name: itemName,
                uri: imgUrl,
                type: 'gallery',
              })
            }
          }
        } catch {
          // 画廊拉取失败不阻塞导卡
        }
      })(),
    )
  }

  // 拉取 Chub 外链关联世界书（如 Miyu 的 The Bunny Bible #5310343）
  for (const lbId of relatedIds) {
    subTasks.push(
      (async () => {
        try {
          const lbJson = await fetchChubJson(
            `https://gateway.chub.ai/api/lorebooks/${lbId}?full=true`,
            4 * 1024 * 1024,
          )
          if (lbJson) {
            const lbNode = (lbJson.node && typeof lbJson.node === 'object' ? lbJson.node : lbJson) as Record<
              string,
              unknown
            >
            const lbDef = (lbNode.definition && typeof lbNode.definition === 'object'
              ? lbNode.definition
              : lbNode) as Record<string, unknown>
            const rawBook =
              lbDef.embedded_lorebook && typeof lbDef.embedded_lorebook === 'object'
                ? lbDef.embedded_lorebook
                : lbDef
            const lbName = typeof lbNode.name === 'string' && lbNode.name.trim() ? lbNode.name.trim() : `Chub 世界书 #${lbId}`
            const books = importWorldbookJson(rawBook, {
              fallbackName: lbName,
              source: 'embedded',
              idPrefix: `wb-chub-${lbId}`,
            })
            for (const b of books) {
              if (b.entries.length > 0) result.relatedLorebooks.push(b)
            }
          }
        } catch {
          // 外链世界书拉取失败不阻塞导卡
        }
      })(),
    )
  }

  if (subTasks.length > 0) {
    await Promise.allSettled(subTasks)
  }
  return result
}

const ASSET_MIME_MAP: Record<string, string> = {
  png: 'image/png',
  webp: 'image/webp',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  avif: 'image/avif',
}

function detectImageExtFromBytes(bytes: Uint8Array): string | null {
  if (bytes.length >= 12) {
    if (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return 'webp'
    }
    if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
      return 'avif'
    }
  }
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpg'
  }
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'gif'
  }
  return null
}

/**
 * 提取 RisuAI 角色卡 `extensions.risuai.additionalAssets` 中以内联纯 Base64 或 data URL 存放的差分表情图。
 */
function extractRisuInlineAssets(rawCard: Record<string, unknown>): CharxEmbeddedFile[] {
  const data =
    rawCard.data && typeof rawCard.data === 'object' && !Array.isArray(rawCard.data)
      ? (rawCard.data as Record<string, unknown>)
      : rawCard
  const extObj =
    data.extensions && typeof data.extensions === 'object' && !Array.isArray(data.extensions)
      ? (data.extensions as Record<string, unknown>)
      : null
  const risuai =
    extObj?.risuai && typeof extObj.risuai === 'object' && !Array.isArray(extObj.risuai)
      ? (extObj.risuai as Record<string, unknown>)
      : null
  const list = Array.isArray(risuai?.additionalAssets) ? risuai.additionalAssets : []
  if (list.length === 0) return []

  const out: CharxEmbeddedFile[] = []
  for (let i = 0; i < list.length && out.length < MAX_EMBEDDED_ASSET_FILES; i++) {
    const item = list[i]
    if (!Array.isArray(item) || item.length < 2) continue
    const name = String(item[0] ?? '').trim()
    const rawPayload = typeof item[1] === 'string' ? item[1].trim() : ''
    if (!name || !rawPayload) continue
    if (/^https?:\/\//i.test(rawPayload) || rawPayload.startsWith('/api/tavern/')) continue
    const cleanedB64 = rawPayload.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '').replace(/\s+/g, '')
    if (cleanedB64.length < 32 || !/^[A-Za-z0-9+/=]+$/.test(cleanedB64.slice(0, 32))) continue
    try {
      const buf = Buffer.from(cleanedB64, 'base64')
      if (buf.length === 0 || buf.length > MAX_SINGLE_ASSET_BYTES) continue
      const detectedExt = detectImageExtFromBytes(buf)
      if (!detectedExt) continue
      out.push({
        entryPath: `risuai/${name}.${detectedExt}`,
        name,
        ext: detectedExt,
        bytes: buf,
      })
    } catch {
      // 跳过损坏的单条 base64 资产
    }
  }
  return out
}

function sanitizeAssetFilename(rawName: string, ext: string, index: number): string {
  const safeBase = rawName
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 72)
  const safeExt = ASSET_MIME_MAP[ext.toLowerCase()] ? ext.toLowerCase() : 'png'
  return `${safeBase || `asset_${index}`}.${safeExt}`
}

function persistCharxAssets(
  deps: RouteDeps,
  cardId: string,
  rawCard: Record<string, unknown>,
  embeddedFiles: CharxEmbeddedFile[],
  existingAssets: CardAssetEntry[] | undefined,
): { assets: CardAssetEntry[]; avatarDataUrl?: string } {
  const assetsDir = path.join(deps.paths.libraryDir, 'assets', cardId)
  ensureDir(assetsDir)

  // 从 rawCard.data.assets 建立 embeded:// 路径到逻辑名的映射
  const rawData =
    rawCard.data && typeof rawCard.data === 'object' && !Array.isArray(rawCard.data)
      ? (rawCard.data as Record<string, unknown>)
      : rawCard
  const metaByPath = new Map<string, { name: string; type?: string; ext?: string }>()
  if (Array.isArray(rawData.assets)) {
    for (const item of rawData.assets) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const uri = String(rec.uri || '').trim()
      const name = String(rec.name || '').trim()
      if (!uri || !name) continue
      const rel = uri.replace(/^embeded:\/\//i, '').replace(/^embedded:\/\//i, '').replace(/^\/+/, '')
      if (rel) {
        metaByPath.set(rel.toLowerCase(), {
          name,
          type: typeof rec.type === 'string' ? rec.type : undefined,
          ext: typeof rec.ext === 'string' ? rec.ext : undefined,
        })
      }
    }
  }

  const out: CardAssetEntry[] = [...(existingAssets ?? [])]
  const seen = new Set(out.map((a) => a.name.toLowerCase()))
  const usedFiles = new Set<string>()
  let avatarDataUrl: string | undefined

  const limited = embeddedFiles.slice(0, MAX_EMBEDDED_ASSET_FILES)
  for (let i = 0; i < limited.length; i++) {
    const f = limited[i]!
    if (f.bytes.byteLength === 0 || f.bytes.byteLength > MAX_SINGLE_ASSET_BYTES) continue
    const normPath = f.entryPath.replace(/^\/+/, '').toLowerCase()
    const meta = metaByPath.get(normPath)
    const logicalName = (meta?.name || f.name).trim()
    if (!logicalName) continue

    const realExt = detectImageExtFromBytes(f.bytes) || meta?.ext || f.ext
    let fileName = sanitizeAssetFilename(logicalName, realExt, i)
    let suffix = 1
    while (usedFiles.has(fileName.toLowerCase())) {
      fileName = sanitizeAssetFilename(`${logicalName}_${suffix++}`, realExt, i)
    }
    usedFiles.add(fileName.toLowerCase())

    fs.writeFileSync(path.join(assetsDir, fileName), f.bytes)
    const url = `/api/tavern/cards/${encodeURIComponent(cardId)}/assets/${encodeURIComponent(fileName)}`
    const isMainIcon =
      meta?.type === 'icon' ||
      logicalName.toLowerCase() === 'main' ||
      normPath.includes('icon/images/main')
    if (isMainIcon && !avatarDataUrl && f.bytes.byteLength <= MAX_AVATAR_BYTES) {
      const mime = ASSET_MIME_MAP[f.ext.toLowerCase()] || 'image/png'
      avatarDataUrl = `data:${mime};base64,${Buffer.from(f.bytes).toString('base64')}`
    }
    if (!seen.has(logicalName.toLowerCase())) {
      seen.add(logicalName.toLowerCase())
      out.push({
        name: logicalName,
        uri: url,
        type: meta?.type || 'emotion',
        ext: realExt,
      })
    }
  }

  return { assets: out, avatarDataUrl }
}

async function handleCardImportFromUrl(
  deps: RouteDeps,
  body: CardImportUrlRequest,
): Promise<CardImportResponse> {
  const rawUrl = String(body.url || '').trim()
  if (!rawUrl) {
    throw new HttpError(400, '请输入角色卡下载链接（https://...）')
  }
  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawUrl)
  } catch {
    throw new HttpError(400, '角色卡链接格式无效，请粘贴完整的 https:// 链接')
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    throw new HttpError(400, '仅支持 http:// 或 https:// 角色卡链接')
  }
  if (isBlockedPrivateHost(parsedUrl.hostname)) {
    throw new HttpError(400, '不允许从本机或内网地址导入角色卡')
  }

  // 自动识别 chub.ai / characterhub.org 角色详情页链接并转为 V2 PNG 直链
  const chubResolved = resolveChubCardUrl(parsedUrl.toString())
  const targetUrl = chubResolved ? chubResolved.pngUrl : parsedUrl.toString()

  const chubEnrichPromise = chubResolved ? fetchChubEnrichment(chubResolved) : Promise.resolve(null)

  let fetched
  try {
    fetched = await fetchBufferWithSystemProxy(targetUrl, {
      maxBytes: MAX_REMOTE_CARD_BYTES,
      timeoutMs: 35_000,
      userAgent: CHUB_BROWSER_UA,
      accept: 'image/png,application/json,application/zip,*/*;q=0.8',
    })
  } catch (err) {
    if (err instanceof RemoteSizeLimitError) {
      throw new HttpError(413, '远程角色卡文件超过 35 MB 上限')
    }
    if (err instanceof RemoteUrlBlockedError) {
      throw new HttpError(400, err.message)
    }
    const msg = err instanceof Error ? err.message : String(err)
    throw new HttpError(502, `下载角色卡失败（请确认代理软件已开启或链接未过期，也可在浏览器另存 PNG 后拖入）：${msg}`)
  }

  if (fetched.status < 200 || fetched.status >= 300) {
    throw new HttpError(
      502,
      fetched.status === 403 || fetched.status === 404 || fetched.status === 410
        ? `远程角色卡链接已失效或无权访问（HTTP ${fetched.status}，Discord 链接具有时效性，请重新获取）`
        : `下载角色卡失败（HTTP ${fetched.status}）`,
    )
  }

  const contentType = fetched.contentType
  const buf = fetched.buffer
  if (buf.length === 0) {
    throw new HttpError(400, '远程链接返回了空文件')
  }

  // Detect HTML error/login pages cleanly instead of throwing cryptic JSON parse errors
  if (
    !isPngBytes(buf) &&
    !isZipBytes(buf) &&
    (contentType.includes('text/html') || /^\s*<(?:!doctype|html)\b/i.test(buf.subarray(0, 256).toString('utf8')))
  ) {
    throw new HttpError(400, '该链接返回的是网页而非 PNG/JSON 角色卡（可能已过期或需要登录，请下载后拖入）')
  }

  const chubEnrich = await chubEnrichPromise

  let finalParsed = parsedUrl
  try {
    finalParsed = new URL(fetched.finalUrl)
  } catch {
    // keep initial parsedUrl
  }
  const pathTail = decodeURIComponent(finalParsed.pathname.split('/').filter(Boolean).pop() || '')
  const fileName = chubResolved
    ? `${chubResolved.slug}.png`
    : /\.(?:png|json|charx|zip)$/i.test(pathTail)
      ? pathTail
      : isZipBytes(buf)
        ? 'remote-card.charx'
        : isPngBytes(buf)
          ? 'remote-card.png'
          : 'remote-card.json'

  return handleCardImport(
    deps,
    {
      fileName,
      fileBase64: buf.toString('base64'),
      ...(chubEnrich?.avatarDataUrl ? { avatarDataUrl: chubEnrich.avatarDataUrl } : {}),
      dryRun: body.dryRun,
      importEmbeddedWorldbook: body.importEmbeddedWorldbook,
    },
    chubEnrich ?? undefined,
  )
}

export function handleCardImport(
  deps: RouteDeps,
  body: CardImportRequest,
  chubEnrich?: ChubRemoteEnrichment,
): CardImportResponse {
  const fileName = String(body.fileName || 'card').trim()
  const fallbackName = fileName.replace(/\.(?:png|json|charx|zip)$/i, '').trim() || '未命名角色'

  let rawCard: Record<string, unknown>
  let avatarDataUrl: string | undefined
  let charxEmbeddedFiles: CharxEmbeddedFile[] = []

  if (typeof body.fileBase64 === 'string' && body.fileBase64.trim()) {
    const cleaned = body.fileBase64.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '')
    const buf = Buffer.from(cleaned, 'base64')
    if (isPngBytes(buf)) {
      try {
        rawCard = extractPngCardJson(buf, (compressed) => inflateSync(compressed))
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : '无法解析 PNG 角色卡数据')
      }
      // 若调用方已提供轻量 avatar.webp 缩略图，优先采用以防多 MB PNG 撑大 cards.json
      if (
        typeof body.avatarDataUrl === 'string' &&
        /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(body.avatarDataUrl)
      ) {
        avatarDataUrl = body.avatarDataUrl
      } else if (buf.length <= MAX_AVATAR_BYTES) {
        avatarDataUrl = `data:image/png;base64,${cleaned}`
      }
    } else if (isZipBytes(buf)) {
      try {
        const pkg = extractCharxPackage(buf, (compressed) => inflateRawSync(compressed))
        rawCard = pkg.rawCard
        charxEmbeddedFiles = pkg.embeddedFiles
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : '无法解析 .charx 角色卡包')
      }
    } else {
      try {
        const parsed: unknown = JSON.parse(buf.toString('utf8'))
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('角色卡 JSON 顶层必须是对象')
        }
        rawCard = parsed as Record<string, unknown>
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : '无法解析角色卡文件')
      }
    }
  } else if (typeof body.jsonText === 'string' && body.jsonText.trim()) {
    try {
      const parsed: unknown = JSON.parse(body.jsonText)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('角色卡 JSON 顶层必须是对象')
      }
      rawCard = parsed as Record<string, unknown>
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : '无效的角色卡 JSON')
    }
    if (
      typeof body.avatarDataUrl === 'string' &&
      /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(body.avatarDataUrl) &&
      Buffer.byteLength(body.avatarDataUrl, 'utf8') <= MAX_AVATAR_BYTES * 2
    ) {
      avatarDataUrl = body.avatarDataUrl
    }
  } else {
    throw new HttpError(400, '请提供 PNG Base64（fileBase64）或角色卡 JSON（jsonText）')
  }

  const inspection = inspectAndParseCard(rawCard, { avatarDataUrl, fallbackName })
  // 从 PNG/JSON 卡的 extensions.risuai.additionalAssets 中提取纯 Base64 差分立绘
  const risuInlineFiles = extractRisuInlineAssets(rawCard)
  if (risuInlineFiles.length > 0) {
    charxEmbeddedFiles = [...charxEmbeddedFiles, ...risuInlineFiles]
  }
  // 合并 Chub 元信息：官方画廊图集、tagline、来源链接及外链关联世界书
  if (chubEnrich) {
    inspection.card.sourceUrl = chubEnrich.sourceUrl
    if (chubEnrich.tagline) inspection.card.tagline = chubEnrich.tagline
    if (chubEnrich.gallery.length > 0) {
      const merged: CardAssetEntry[] = [...chubEnrich.gallery]
      const seenUri = new Set(merged.map((g) => g.uri))
      for (const g of inspection.card.gallery ?? []) {
        if (!seenUri.has(g.uri)) {
          seenUri.add(g.uri)
          merged.push(g)
        }
      }
      inspection.card.gallery = merged
      inspection.summary.galleryCount = merged.length
    }
    if (!inspection.card.backgroundImage && inspection.card.gallery?.[0]?.uri) {
      inspection.card.backgroundImage = inspection.card.gallery[0].uri
    }
    if (chubEnrich.relatedLorebooks.length > 0) {
      if (!inspection.embeddedWorldbook) {
        const first = chubEnrich.relatedLorebooks[0]!
        const extraEntries = chubEnrich.relatedLorebooks.slice(1).flatMap((b) => b.entries)
        inspection.embeddedWorldbook = {
          ...first,
          id: `wb-emb-${inspection.card.id}-0`,
          name: `${inspection.card.name} · ${first.name}`,
          source: 'embedded',
          sourceCardId: inspection.card.id,
          entries: [...first.entries, ...extraEntries],
        }
      } else {
        const extraEntries = chubEnrich.relatedLorebooks.flatMap((b) => b.entries)
        inspection.embeddedWorldbook = {
          ...inspection.embeddedWorldbook,
          entries: [...inspection.embeddedWorldbook.entries, ...extraEntries],
        }
      }
      inspection.summary.worldbookEntries = inspection.embeddedWorldbook.entries.length
    }
  }
  if (charxEmbeddedFiles.length > 0) {
    const existingCount = inspection.card.assets?.length ?? 0
    inspection.summary.assetCount = Math.max(existingCount, charxEmbeddedFiles.length)
  }
  if (body.dryRun === true) {
    return { inspection, saved: false }
  }

  // 同源链接（或同名同作者 Chub 卡）去重：原地更新保留 ID 与既有会话绑定
  const existingMatch = chubEnrich
    ? deps.libraryStore.listCards().find(
        (c) =>
          (c.sourceUrl && c.sourceUrl === chubEnrich.sourceUrl) ||
          (c.name.toLowerCase() === inspection.card.name.toLowerCase() &&
            (c.creator || '').toLowerCase() === (inspection.card.creator || '').toLowerCase() &&
            Boolean(inspection.card.creator)),
      )
    : undefined
  const finalCardId = existingMatch?.id || inspection.card.id

  let savedWorldbook: Worldbook | null = null
  if (inspection.embeddedWorldbook && body.importEmbeddedWorldbook !== false) {
    const wbToSave: Worldbook = {
      ...inspection.embeddedWorldbook,
      id: existingMatch?.embeddedWorldbookId || `wb-emb-${finalCardId}-0`,
      sourceCardId: finalCardId,
    }
    savedWorldbook = deps.libraryStore.saveWorldbook(wbToSave)
  }

  let persistedAssets = inspection.card.assets
  let resolvedAvatar = inspection.card.avatar
  if (charxEmbeddedFiles.length > 0) {
    const saved = persistCharxAssets(
      deps,
      finalCardId,
      rawCard,
      charxEmbeddedFiles,
      inspection.card.assets,
    )
    persistedAssets = saved.assets
    if (!resolvedAvatar && saved.avatarDataUrl) {
      resolvedAvatar = saved.avatarDataUrl
    }
  }

  const cardToSave: CharacterCard = {
    ...inspection.card,
    id: finalCardId,
    avatar: resolvedAvatar,
    ...(persistedAssets && persistedAssets.length > 0 ? { assets: persistedAssets } : {}),
    embeddedWorldbookId: savedWorldbook?.id,
  }
  const savedCard = deps.libraryStore.saveCard(cardToSave)
  return {
    inspection,
    saved: true,
    card: savedCard,
    embeddedWorldbook: savedWorldbook,
  }
}

async function handleEntityCrud<T>(
  method: string,
  segments: string[],
  req: IncomingMessage,
  res: ServerResponse,
  opts: {
    label: string
    list: () => T[]
    get?: (id: string) => T | null
    create: (body: Partial<T>) => T
    update: (id: string, body: Partial<T>) => T | null
    remove: (id: string) => boolean
    validateCreate?: (body: Partial<T>) => void
    maxBodyBytes?: number
  },
): Promise<boolean> {
  const limit = opts.maxBodyBytes ?? MAX_BODY_DEFAULT
  if (segments.length === 1 && method === 'GET') {
    sendOk(res, opts.list())
    return true
  }
  if (segments.length === 1 && method === 'POST') {
    const body = await readJsonBody<Partial<T>>(req, limit)
    opts.validateCreate?.(body)
    sendOk(res, opts.create(body), 201)
    return true
  }
  if (segments.length === 2) {
    const id = validateIdParam(segments[1]!)
    if (method === 'GET' && opts.get) {
      const item = opts.get(id)
      if (!item) throw new HttpError(404, `${opts.label}不存在：${id}`)
      sendOk(res, item)
      return true
    }
    if (method === 'PUT' || method === 'POST') {
      const body = await readJsonBody<Partial<T>>(req, limit)
      const updated = opts.update(id, body)
      if (!updated) throw new HttpError(404, `${opts.label}不存在：${id}`)
      sendOk(res, updated)
      return true
    }
    if (method === 'DELETE') {
      const deleted = opts.remove(id)
      if (!deleted) throw new HttpError(404, `${opts.label}不存在：${id}`)
      sendOk(res, { deleted: true, id })
      return true
    }
  }
  return false
}

export async function handleLibraryRoute(
  deps: RouteDeps,
  method: string,
  segments: string[],
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { ctx, paths, libraryStore, sessionStore } = deps
  const resource = segments[0]

  if (resource === 'cards') {
    if (segments.length === 2 && segments[1] === 'import' && method === 'POST') {
      const body = await readJsonBody<CardImportRequest>(req, MAX_BODY_CARD_IMPORT)
      const result = handleCardImport(deps, body)
      sendOk(res, result, result.saved ? 201 : 200)
      return true
    }
    if (segments.length === 2 && segments[1] === 'import-url' && method === 'POST') {
      const body = await readJsonBody<CardImportUrlRequest>(req, MAX_BODY_DEFAULT)
      const result = await handleCardImportFromUrl(deps, body)
      sendOk(res, result, result.saved ? 201 : 200)
      return true
    }
    if (segments.length === 3 && segments[2] === 'avatar' && method === 'GET') {
      const id = validateIdParam(segments[1]!)
      const card = libraryStore.getCard(id)
      if (!card || !card.avatar) throw new HttpError(404, `角色卡头像不存在：${id}`)
      const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(card.avatar)
      if (!m) throw new HttpError(404, `角色卡头像格式无效：${id}`)
      const buf = Buffer.from(m[2]!.replace(/\s+/g, ''), 'base64')
      res.writeHead(200, {
        'Content-Type': m[1]!.toLowerCase(),
        'Content-Length': String(buf.length),
        'Cache-Control': 'private, max-age=86400',
      })
      res.end(buf)
      return true
    }
    if (segments.length === 4 && segments[2] === 'assets' && method === 'GET') {
      const id = validateIdParam(segments[1]!)
      const rawFile = decodeSegment(segments[3]!)
      if (!rawFile || rawFile.includes('/') || rawFile.includes('\\') || rawFile.includes('..')) {
        throw new HttpError(400, '无效的资产文件名')
      }
      const assetsDir = path.resolve(path.join(paths.libraryDir, 'assets', id))
      const filePath = path.resolve(path.join(assetsDir, rawFile))
      if (!filePath.startsWith(assetsDir + path.sep) || !fs.existsSync(filePath)) {
        throw new HttpError(404, `角色卡资产不存在：${rawFile}`)
      }
      const ext = path.extname(filePath).replace(/^\./, '').toLowerCase()
      const mime = ASSET_MIME_MAP[ext] || 'application/octet-stream'
      const buf = fs.readFileSync(filePath)
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': String(buf.length),
        'Cache-Control': 'private, max-age=86400',
      })
      res.end(buf)
      return true
    }
    if (segments.length === 3 && segments[2] === 'export' && method === 'GET') {
      const id = validateIdParam(segments[1]!)
      const card = libraryStore.getCard(id)
      if (!card) throw new HttpError(404, `角色卡不存在：${id}`)
      const embedded = card.embeddedWorldbookId
        ? libraryStore.getWorldbook(card.embeddedWorldbookId)
        : null
      const stJson = exportCardAsStV2(card, embedded)
      if (url.searchParams.get('raw') === '1') sendJson(res, 200, stJson)
      else sendOk(res, stJson)
      return true
    }
    return handleEntityCrud<CharacterCard>(method, segments, req, res, {
      label: '角色卡',
      maxBodyBytes: MAX_BODY_CARD_IMPORT,
      list: () => libraryStore.listCards(),
      get: (id) => libraryStore.getCard(id),
      create: (b) => libraryStore.createCard(b),
      update: (id, b) => libraryStore.updateCard(id, b),
      remove: (id) => {
        const ok = libraryStore.deleteCard(id)
        if (ok) {
          const assetsDir = path.join(paths.libraryDir, 'assets', id)
          if (fs.existsSync(assetsDir)) {
            fs.rmSync(assetsDir, { recursive: true, force: true })
          }
        }
        return ok
      },
    })
  }

  if (resource === 'worldbooks') {
    if (segments.length === 2 && segments[1] === 'import' && method === 'POST') {
      const body = await readJsonBody<Record<string, unknown>>(req, MAX_BODY_CARD_IMPORT)
      const parsed = parseImportJson(body)
      const fallbackName = String(body.name || body.fileName || '导入世界书').replace(/\.json$/i, '')
      const books = importWorldbookJson(parsed, { fallbackName, source: 'global' })
      if (books.length === 0) throw new HttpError(400, '未能从导入数据中解析出有效世界书条目')
      const saved = books.map((b) => libraryStore.saveWorldbook(b))
      sendOk(res, saved, 201)
      return true
    }
    if (segments.length === 3 && segments[2] === 'export' && method === 'GET') {
      const id = validateIdParam(segments[1]!)
      const book = libraryStore.getWorldbook(id)
      if (!book) throw new HttpError(404, `世界书不存在：${id}`)
      const exported = exportWorldbookAsSt(book)
      if (url.searchParams.get('raw') === '1') sendJson(res, 200, exported)
      else sendOk(res, exported)
      return true
    }
    if (segments.length === 3 && segments[2] === 'meta' && (method === 'POST' || method === 'PUT')) {
      const id = validateIdParam(segments[1]!)
      const body = await readJsonBody<WorldbookMetaPatch>(req, MAX_BODY_DEFAULT)
      const patch: Partial<Worldbook> = {}
      if (typeof body.name === 'string') patch.name = body.name
      if (typeof body.description === 'string') patch.description = body.description
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
      if (body.triggerMode === 'full' || body.triggerMode === 'keyword') {
        patch.triggerMode = body.triggerMode
      }
      const updated = libraryStore.updateWorldbook(id, patch)
      if (!updated) throw new HttpError(404, `世界书不存在：${id}`)
      const resp: WorldbookMetaResponse = {
        id: updated.id,
        name: updated.name,
        description: updated.description,
        enabled: updated.enabled,
        triggerMode: updated.triggerMode,
        updatedAt: updated.updatedAt,
      }
      sendOk(res, resp)
      return true
    }
    if (
      segments.length === 4 &&
      segments[2] === 'entries' &&
      (method === 'POST' || method === 'PUT')
    ) {
      const id = validateIdParam(segments[1]!)
      const entryId = decodeSegment(segments[3]!).trim()
      if (!entryId) throw new HttpError(400, '缺少词条 ID')
      const body = await readJsonBody<Partial<WorldbookEntry>>(req, MAX_BODY_DEFAULT)
      const result = libraryStore.updateWorldbookEntry(id, entryId, body)
      if (!result) throw new HttpError(404, `世界书或词条不存在：${id}/${entryId}`)
      const resp: WorldbookEntryPatchResponse = {
        worldbookId: result.book.id,
        entry: result.entry,
        updatedAt: result.book.updatedAt,
      }
      sendOk(res, resp)
      return true
    }
    return handleEntityCrud<Worldbook>(method, segments, req, res, {
      label: '世界书',
      maxBodyBytes: MAX_BODY_CARD_IMPORT,
      list: () => libraryStore.listWorldbooks(),
      get: (id) => libraryStore.getWorldbook(id),
      create: (b) => libraryStore.createWorldbook(b),
      update: (id, b) => libraryStore.updateWorldbook(id, b),
      remove: (id) => libraryStore.deleteWorldbook(id),
    })
  }

  if (resource === 'presets') {
    if (segments.length === 2 && segments[1] === 'import' && method === 'POST') {
      const body = await readJsonBody<Record<string, unknown>>(req, MAX_BODY_CARD_IMPORT)
      const parsed = parseImportJson(body)
      const fallbackName = String(body.name || body.fileName || '导入写作预设').replace(/\.json$/i, '')
      const converted = convertStPreset(parsed, fallbackName)
      sendOk(res, libraryStore.savePreset(converted), 201)
      return true
    }
    return handleEntityCrud<WritingPreset>(method, segments, req, res, {
      label: '写作预设',
      maxBodyBytes: MAX_BODY_CARD_IMPORT,
      list: () => libraryStore.listPresets(),
      get: (id) => libraryStore.getPreset(id),
      create: (b) => libraryStore.createPreset(b),
      update: (id, b) => libraryStore.updatePreset(id, b),
      remove: (id) => libraryStore.deletePreset(id),
    })
  }

  if (resource === 'personas') {
    return handleEntityCrud<PlayerPersona>(method, segments, req, res, {
      label: '玩家人设',
      list: () => libraryStore.listPersonas(),
      create: (b) => libraryStore.createPersona(b),
      update: (id, b) => libraryStore.updatePersona(id, b),
      remove: (id) => libraryStore.deletePersona(id),
    })
  }

  if (resource === 'regex') {
    if (segments.length === 2 && segments[1] === 'test' && method === 'POST') {
      const body = await readJsonBody<{
        text?: string
        rules?: RegexRule[]
        rule?: RegexRule
        sessionId?: string
        placement?: 1 | 2
        mode?: 'display' | 'prompt'
        depth?: number
        user?: string
        char?: string
        persona?: string
      }>(req, MAX_BODY_DEFAULT)

      let rules: RegexRule[]
      if (body.rule) {
        rules = [body.rule]
      } else if (Array.isArray(body.rules)) {
        rules = body.rules
      } else if (body.sessionId) {
        const b = resolveEffectiveBinding(ctx, paths, sessionStore, libraryStore, body.sessionId)
        rules = resolveSessionResources(b, libraryStore).activeRegexRules
      } else {
        rules = libraryStore.listRegexRules()
      }

      const resObj = applyRegexRules(String(body.text ?? ''), rules, {
        placement: body.placement === 1 ? 1 : 2,
        mode: body.mode === 'prompt' ? 'prompt' : 'display',
        depth: typeof body.depth === 'number' ? body.depth : undefined,
        macros: {
          user: body.user,
          char: body.char,
          persona: body.persona,
        },
      })
      sendOk(res, resObj)
      return true
    }

    return handleEntityCrud<RegexRule>(method, segments, req, res, {
      label: '正则规则',
      list: () => libraryStore.listRegexRules(),
      create: (b) => libraryStore.createRegexRule(b),
      update: (id, b) => libraryStore.updateRegexRule(id, b),
      remove: (id) => libraryStore.deleteRegexRule(id),
      validateCreate: (body) => {
        if (!body.findRegex || !String(body.findRegex).trim()) {
          throw new HttpError(400, '正则规则缺少 findRegex')
        }
      },
    })
  }

  return false
}

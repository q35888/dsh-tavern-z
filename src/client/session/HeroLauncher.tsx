/**
 * Compact Blank-Session Greeting Launcher (`conversation.input.dock`).
 *
 * Shown ONLY when Tavern is enabled on a blank session whose bound card has greetings.
 * Also registers DSH `inputActions` into `tavernStore` for clean Lexical text delivery.
 */

import { useEffect, useMemo, useState } from 'react'
import {
  buildChineseOpeningTrigger,
  parseGreetingMeta,
  type ParsedGreetingMeta,
} from '../../core/greeting-parser'
import { stripGreetingEnvelopes } from '../../core/macro-engine'
import { resolveInteractiveGreeting } from '../../core/regex-engine'
import { api } from '../api'
import { IconChevron, IconPlay, IconSparkles, IconX } from '../components/Icons'
import { Badge, Button, Modal, monogramGradient } from '../components/ui'
import { openHudFloat } from '../renderer/sandbox-hud'
import { buildMediaProxyUrl } from '../renderer/stage-backdrop'
import { tavernStore, useBootstrap, useSessionDetail, type DshInputActionsLike } from '../store'
import { StreamStatusBanner } from './StreamStatusBanner'

interface ConversationSnapLike {
  activeTargets?: ReadonlySet<string>
}

interface SessionSnapLike {
  blank?: boolean
  awaitingFirstTurn?: boolean
  running?: boolean
}

export interface HeroLauncherProps {
  sessionId?: string
  inputActions?: DshInputActionsLike
  useConversation?: <T>(selector: (snap: ConversationSnapLike) => T) => T
  useSession?: <T>(selector: (snap: SessionSnapLike) => T) => T
}

function BlankStateGate({
  useConversation,
  useSession,
  children,
}: {
  useConversation?: HeroLauncherProps['useConversation']
  useSession?: HeroLauncherProps['useSession']
  children: (isBlank: boolean) => React.ReactNode
}) {
  if (useSession && useConversation) {
    return (
      <BothHooksGate useSession={useSession} useConversation={useConversation}>
        {children}
      </BothHooksGate>
    )
  }
  if (useSession) {
    return <SessionHookGate useSession={useSession}>{children}</SessionHookGate>
  }
  if (useConversation) {
    return <ConvHookGate useConversation={useConversation}>{children}</ConvHookGate>
  }
  return <>{children(true)}</>
}

function BothHooksGate({
  useSession,
  useConversation,
  children,
}: {
  useSession: NonNullable<HeroLauncherProps['useSession']>
  useConversation: NonNullable<HeroLauncherProps['useConversation']>
  children: (isBlank: boolean) => React.ReactNode
}) {
  const sessionBlank = useSession((s) => Boolean(s?.blank || s?.awaitingFirstTurn) && !s?.running)
  const noTargets = useConversation((c) => (c?.activeTargets?.size ?? 0) === 0)
  return <>{children(sessionBlank && noTargets)}</>
}

function SessionHookGate({
  useSession,
  children,
}: {
  useSession: NonNullable<HeroLauncherProps['useSession']>
  children: (isBlank: boolean) => React.ReactNode
}) {
  const sessionBlank = useSession((s) => Boolean(s?.blank || s?.awaitingFirstTurn) && !s?.running)
  return <>{children(sessionBlank)}</>
}

function ConvHookGate({
  useConversation,
  children,
}: {
  useConversation: NonNullable<HeroLauncherProps['useConversation']>
  children: (isBlank: boolean) => React.ReactNode
}) {
  const noTargets = useConversation((c) => (c?.activeTargets?.size ?? 0) === 0)
  return <>{children(noTargets)}</>
}

export function HeroLauncher({
  sessionId,
  inputActions,
  useConversation,
  useSession,
}: HeroLauncherProps) {
  const { bootstrap } = useBootstrap()
  const { detail } = useSessionDetail(sessionId)
  const [greetingIdx, setGreetingIdx] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const [preparing, setPreparing] = useState(false)
  const [episodeModalOpen, setEpisodeModalOpen] = useState(false)

  useEffect(() => {
    if (!sessionId || !inputActions) return
    return tavernStore.registerInputActions(sessionId, inputActions)
  }, [sessionId, inputActions])

  useEffect(() => {
    setDismissed(false)
    if (detail) {
      setGreetingIdx(detail.binding.greetingIndex ?? detail.defaultGreetingIndex ?? 0)
    }
  }, [sessionId, detail?.card?.id, detail?.binding.greetingIndex, detail?.defaultGreetingIndex])

  const greetingsList = detail?.greetings ?? []
  const safeGreetingIdx =
    greetingsList.length > 0
      ? ((greetingIdx % greetingsList.length) + greetingsList.length) % greetingsList.length
      : 0
  const currentGreetingRaw = greetingsList[safeGreetingIdx] ?? ''
  const parsedGreetings: ParsedGreetingMeta[] = useMemo(
    () =>
      greetingsList.map((raw, idx) =>
        parseGreetingMeta(raw, idx, {
          char: detail?.card?.name || '角色',
          user: detail?.persona?.name || '你',
        }),
      ),
    [greetingsList, detail?.card?.name, detail?.persona?.name],
  )
  const currentMeta = parsedGreetings[safeGreetingIdx] ?? null
  const preferChinese = bootstrap?.config?.preferChineseOutput !== false
  const interactiveGreeting = useMemo(() => {
    if (!detail?.binding.enabled || !currentGreetingRaw) return null
    return resolveInteractiveGreeting(currentGreetingRaw, detail.activeRegexRules, {
      char: detail.card?.name || '角色',
      user: detail.persona?.name || '用户',
      persona: detail.persona?.description || '',
    })
  }, [
    detail?.binding.enabled,
    detail?.activeRegexRules,
    detail?.card?.name,
    detail?.persona?.name,
    detail?.persona?.description,
    currentGreetingRaw,
  ])

  if (!sessionId) {
    return null
  }

  const streamBanner = (
    <StreamStatusBanner
      sessionId={sessionId}
      enabled={Boolean(detail?.binding.enabled)}
      initialDiagnostic={detail?.lastStreamDiagnostic ?? null}
      useSession={useSession}
    />
  )

  if (dismissed) {
    return streamBanner
  }

  // Blank-session opt-in starter bar when Tavern is not yet enabled on this session
  if (!detail?.binding.enabled || !detail.card) {
    const hasCards = (bootstrap?.cards?.length ?? 0) > 0
    return (
      <>
        {streamBanner}
        <BlankStateGate useConversation={useConversation} useSession={useSession}>
          {(isBlank) => {
            if (!isBlank) return null
            return (
              <div className="tv3-hero-compact">
                <span>
                  {hasCards
                    ? `酒馆就绪（共 ${bootstrap?.cards.length} 张角色卡）— 想在当前会话开启角色扮演？`
                    : '酒馆工作台就绪 — 导入角色卡即可开启角色扮演'}
                </span>
                <div className="tv3-row">
                  {hasCards ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => tavernStore.openBindingModal(sessionId)}
                    >
                      选择角色并启用酒馆
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => tavernStore.openWorkspaceTab('cards')}
                    >
                      打开酒馆工作台
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    aria-label="本次隐藏"
                    onClick={() => setDismissed(true)}
                  >
                    <IconX size={13} />
                  </Button>
                </div>
              </div>
            )
          }}
        </BlankStateGate>
      </>
    )
  }

  const greetings = greetingsList
  if (!greetings || greetings.length === 0) return streamBanner

  const safeIdx = safeGreetingIdx
  const currentRaw = currentGreetingRaw
  const snippet = currentMeta?.cleanSnippet || stripGreetingEnvelopes(currentRaw).replace(/\s+/g, ' ').slice(0, 140)

  const selectGreeting = (nextIdx: number) => {
    setGreetingIdx(nextIdx)
    void api
      .updateSessionBinding(sessionId, { greetingIndex: nextIdx })
      .then((updated) => tavernStore.setSessionDetail(updated))
      .catch(() => {})
  }

  const handleChineseLaunch = async () => {
    if (!currentMeta) return
    setPreparing(true)
    try {
      const updated = await api.updateSessionBinding(sessionId, { greetingIndex: safeIdx })
      tavernStore.setSessionDetail(updated)
      await api.prepareGreeting(sessionId, { index: safeIdx, replace: false }).catch(() => null)
      const trigger = buildChineseOpeningTrigger(currentMeta, card.name)
      const res = tavernStore.deliverTextAndSend(trigger, sessionId)
      if (res === 'sent') {
        tavernStore.toast(`已按「${currentMeta.title}」启动中文开局`, 'ok')
        setDismissed(true)
      } else if (res === 'filled') {
        tavernStore.toast('已填入中文开局指令，请点发送', 'info')
        setDismissed(true)
      } else {
        tavernStore.toast('未能自动写入输入框，请检查光标位置', 'info')
      }
    } catch (err) {
      tavernStore.toast(err instanceof Error ? err.message : '启动中文开局失败', 'err')
    } finally {
      setPreparing(false)
    }
  }

  const handleOpenInteractiveGreeting = async () => {
    if (!interactiveGreeting) return
    setPreparing(true)
    try {
      // Seed initial <VariableInsert> / <initvar> from greeting into session variables first
      await api.prepareGreeting(sessionId, { index: safeIdx, replace: false }).catch(() => null)
      const latestDetail = (await tavernStore.loadSession(sessionId, true).catch(() => null)) || detail
      let closeModal: (() => void) | null = null
      closeModal = openHudFloat(
        `${detail.card?.name || '角色'} · ${interactiveGreeting.title}`,
        interactiveGreeting.html,
        {
          sessionId,
          charName: detail.card?.name || '角色',
          userName: detail.persona?.name || '用户',
          initialVars: latestDetail?.variables?.state ?? detail.variables?.state ?? null,
          messageText: currentRaw,
          modal: true,
          subtitle: '填写开局设定并点击确认后，将自动填入下方输入框',
          onDelivered: () => {
            closeModal?.()
            setDismissed(true)
          },
        },
      )
    } catch (err) {
      tavernStore.toast(err instanceof Error ? err.message : '打开开局界面失败', 'err')
    } finally {
      setPreparing(false)
    }
  }

  const handleInsertGreeting = async () => {
    setPreparing(true)
    try {
      const res = await api.prepareGreeting(sessionId, { index: safeIdx, replace: false })
      const text = res.text || stripGreetingEnvelopes(currentRaw)
      const ok = tavernStore.deliverTextToComposer(text, sessionId, false)
      tavernStore.toast(
        ok ? `已填充第 ${safeIdx + 1} 段开场白到输入框` : '未能自动写入输入框，请检查光标位置',
        ok ? 'ok' : 'info',
      )
      if (ok) setDismissed(true)
    } catch (err) {
      tavernStore.toast(err instanceof Error ? err.message : '准备开场白失败', 'err')
    } finally {
      setPreparing(false)
    }
  }

  const card = detail.card
  const activeCover = currentMeta?.coverImage || card.avatar

  return (
    <>
      {streamBanner}
      <BlankStateGate useConversation={useConversation} useSession={useSession}>
        {(isBlank) => {
          if (!isBlank) return null
          return (
            <div className="tv3-hero">
            <div className="tv3-hero-avatar">
              {activeCover ? (
                <img
                  src={activeCover}
                  alt={currentMeta?.title || card.name}
                  referrerPolicy="no-referrer"
                  onError={(e) => {
                    const el = e.currentTarget
                    if (el.dataset.tv3Proxied === '1') return
                    el.dataset.tv3Proxied = '1'
                    if (/^https?:\/\//i.test(activeCover)) {
                      el.src = buildMediaProxyUrl(activeCover)
                    } else if (card.avatar && el.src !== card.avatar) {
                      el.src = card.avatar
                    }
                  }}
                />
              ) : (
                <div
                  className="tv3-char-monogram"
                  style={{ fontSize: 18, background: monogramGradient(card.name) }}
                >
                  {(card.name[0] || '?').toUpperCase()}
                </div>
              )}
            </div>

            <div className="tv3-hero-main">
              <div className="tv3-hero-top">
                <span className="tv3-hero-name">{card.name}</span>
                {greetings.length > 1 ? (
                  <select
                    className="tv3-select"
                    style={{ width: 'auto', maxWidth: 210, padding: '2px 8px', fontSize: 11.5 }}
                    aria-label="切换开场白"
                    value={safeIdx}
                    onChange={(e) => selectGreeting(Number(e.target.value) || 0)}
                  >
                    {parsedGreetings.map((meta) => {
                      return (
                        <option key={meta.index} value={meta.index}>
                          #{meta.index + 1} {meta.title}
                        </option>
                      )
                    })}
                  </select>
                ) : (
                  <Badge tone="brand">
                    {currentMeta?.title || `开场白 ${safeIdx + 1} / ${greetings.length}`}
                  </Badge>
                )}
                {currentMeta?.subtitle && <Badge tone="neutral">{currentMeta.subtitle}</Badge>}
                {interactiveGreeting && <Badge tone="success">交互开局页</Badge>}
              </div>
              <div className="tv3-hero-snippet">
                {interactiveGreeting
                  ? `检测到开局交互界面（${interactiveGreeting.title}），点击右侧「打开开局界面」可先填写设定/预览视频再开局`
                  : snippet || '（空白开场白）'}
              </div>
            </div>

            <div className="tv3-hero-actions">
              {greetings.length > 1 && (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    aria-label="上一段开场白"
                    onClick={() => selectGreeting((safeIdx - 1 + greetings.length) % greetings.length)}
                  >
                    <IconChevron size={14} dir="left" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    aria-label="下一段开场白"
                    onClick={() => selectGreeting((safeIdx + 1) % greetings.length)}
                  >
                    <IconChevron size={14} dir="right" />
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setEpisodeModalOpen(true)}
                  >
                    <span>剧集墙 ({greetings.length})</span>
                  </Button>
                </>
              )}
              {interactiveGreeting ? (
                <>
                  <Button
                    variant="primary"
                    size="sm"
                    loading={preparing}
                    onClick={() => void handleOpenInteractiveGreeting()}
                  >
                    <IconSparkles size={12} />
                    <span>打开开局界面</span>
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={preparing}
                    onClick={() => void handleInsertGreeting()}
                  >
                    <span>填充原文</span>
                  </Button>
                </>
              ) : preferChinese && currentMeta?.isEnglish ? (
                <>
                  <Button
                    variant="primary"
                    size="sm"
                    loading={preparing}
                    onClick={() => void handleChineseLaunch()}
                  >
                    <IconSparkles size={12} />
                    <span>中文开局</span>
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={preparing}
                    onClick={() => void handleInsertGreeting()}
                  >
                    <span>原文开场</span>
                  </Button>
                </>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  loading={preparing}
                  onClick={() => void handleInsertGreeting()}
                >
                  <IconPlay size={12} />
                  <span>填充开场白</span>
                </Button>
              )}
              <Button
                variant="secondary"
                size="sm"
                onClick={() => tavernStore.openBindingModal(sessionId)}
              >
                更换角色
              </Button>
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                aria-label="隐藏"
                onClick={() => setDismissed(true)}
              >
                <IconX size={14} />
              </Button>
            </div>
          </div>
          )
        }}
      </BlankStateGate>

      <Modal
        open={episodeModalOpen}
        size="lg"
        title={`${card.name} · 全部开场剧集`}
        badge={<Badge tone="brand">共 {parsedGreetings.length} 幕</Badge>}
        onClose={() => setEpisodeModalOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setEpisodeModalOpen(false)}>
              关闭
            </Button>
            {preferChinese && currentMeta?.isEnglish ? (
              <Button
                variant="primary"
                loading={preparing}
                onClick={() => {
                  setEpisodeModalOpen(false)
                  void handleChineseLaunch()
                }}
              >
                <IconSparkles size={13} />
                <span>以第 {safeIdx + 1} 幕中文开局</span>
              </Button>
            ) : (
              <Button
                variant="primary"
                loading={preparing}
                onClick={() => {
                  setEpisodeModalOpen(false)
                  void handleInsertGreeting()
                }}
              >
                <IconPlay size={13} />
                <span>填充第 {safeIdx + 1} 幕开场白</span>
              </Button>
            )}
          </>
        }
      >
        <div className="tv3-episode-grid">
          {parsedGreetings.map((meta) => {
            const cover = meta.coverImage || card.avatar
            const isActive = meta.index === safeIdx
            return (
              <button
                key={meta.index}
                type="button"
                className={`tv3-episode-card ${isActive ? 'is-active' : ''}`}
                onClick={() => selectGreeting(meta.index)}
              >
                {cover && (
                  <img
                    className="tv3-episode-cover"
                    src={cover}
                    alt={meta.title}
                    loading="lazy"
                    referrerPolicy="no-referrer"
                    onError={(e) => {
                      const el = e.currentTarget
                      if (el.dataset.tv3Proxied === '1') return
                      el.dataset.tv3Proxied = '1'
                      if (/^https?:\/\//i.test(cover)) {
                        el.src = buildMediaProxyUrl(cover)
                      }
                    }}
                  />
                )}
                <div className="tv3-episode-body">
                  <div className="tv3-episode-title">
                    <span>
                      #{meta.index + 1} {meta.title}
                    </span>
                    {isActive && <Badge tone="brand">已选</Badge>}
                  </div>
                  {meta.subtitle && <div className="tv3-episode-sub">{meta.subtitle}</div>}
                  <div className="tv3-episode-snippet">{meta.cleanSnippet || '（空白开场白）'}</div>
                </div>
              </button>
            )
          })}
        </div>
      </Modal>
    </>
  )
}

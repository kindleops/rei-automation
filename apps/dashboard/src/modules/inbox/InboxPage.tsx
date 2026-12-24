import { uniqueChannelName } from '../../lib/data/realtime-channel'
import { useState, useMemo, useEffect, useLayoutEffect, useCallback, useRef, useContext, lazy, Suspense, type ReactNode, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useBackHandler } from '../../domain/navigation/useBackHandler'
import { classifyInboxBucket } from '../../domain/inbox/classifyInboxBucket'
import { createPortal } from 'react-dom'
import { useAuth } from '../../components/auth/AuthProvider'
import { PaneRouteContext, pushRoutePath } from '../../app/router'
import { useInboxData, toWorkflowThread, isInboxDebugEnabled } from './inbox.adapter'
import { useDealDeskSelection } from './useDealDeskSelection'
import { applyThreadReadOnSelect, type ThreadSelectIntent } from './thread-read-policy'
import { contextIdentity, nextDismissal, shouldReanchorFromContext } from './conversation-dismissal'
import { useAppInstance } from '../desktop/workspace/instance-context'
import { useMultiInboxState } from './multi/multi-inbox-store'
import { MultiInboxCountControl, MultiInboxLayout } from './multi/MultiInboxLayout'
import { InboxSecondaryPane } from './multi/InboxSecondaryPane'
import { PaneConversationHeader } from './multi/PaneConversationHeader'
import { getPaneQueryCache } from './multi/pane-data'
import { VisibilityPendingNotice } from './VisibilityPendingNotice'
import { openRealDealIntelligence } from './open-real-app'
import { queueComposerTemplate, scheduleComposerMessage, sendComposerMessage } from './composer-send'
import { retryFailedMessage } from './retry-failed-message'
import { isOutcomeUnknown } from '../../lib/data/send-failure-wording'
import { closePane as closeMultiPane, focusPane as focusMultiPane, openBeside as openMultiBeside, sameViewAs, deskSplitRoomState, setCount as setMultiCount, setPaneLens as setMultiPaneLens, clampCount, type PaneCount } from './multi/multi-inbox-model'
import {
  describeThreadReference,
  resolveThreadRouteKey,
} from '../../domain/inbox/canonical-thread-reference'
import {
  dealDeskThreadMatchesRef,
  resolveDealDeskSelectionKey,
  resolveDealDeskThreadReference,
} from '../../domain/inbox/deal-desk-thread-reference'
import { createComposerDraftStore } from '../../domain/inbox/composer-draft-store'
import { registerUnsavedInputProbe } from '../../shared/build-freshness/build-freshness'
import { DEAL_DESK_RESOURCES } from '../../domain/inbox/selection-request-guard'
import {
  markDealDeskGuardStats,
  markDealDeskMount,
  markDealDeskSelection,
} from '../../domain/inbox/deal-desk-runtime-proof'
import './inbox-universal.css'
import {
  updateThreadStage,
  updateThreadStatus,
  starThread,
  unstarThread,
  pinThread,
  unpinThread,
  archiveThread,
  unarchiveThread,
  markThreadRead,
  markThreadUnread,
  markThreadHot,
  snoozeThread,
  pauseAutomation,
  resumeAutomation,
  suppressThread,
  approveQueueItem,
  cancelQueueItem,
  type InboxStatus,
  type SellerStage,
  type InboxWorkflowThread,
  } from '../../lib/data/inboxWorkflowData'

import { executeAutoReply } from '../../lib/data/inboxAutoReply'


import {
  getQueueProcessorHealth,
  getThreadMessagesPageForThread,
  getThreadMessagesForThread,
  getConversationThreadIdForThread,
  buildThreadContextFromDealContext,
  buildThreadContextFromThread,
  fetchLiveInbox,
  type QueueProcessorHealth,
  type ThreadIntelligenceRecord,
  type ThreadMessage,
  type ThreadContext,
  dedupeMessages,
  toThreadMessage,
  resolveInboxProspectNameWithSource,
} from '../../lib/data/inboxData'
import { getDealContextByProperty, getDealContextByThread, normalizeDealContext, type DealContext } from '../../lib/data/dealContext'

import { fetchQueueModel, type QueueModel } from '../../lib/data/queueData'
import { fetchSmsTemplates, type SmsTemplate } from '../../lib/data/templateData'
import { fetchInboxActivity, logInboxActivity, type InboxActivityEvent } from '../../lib/data/inboxActivityData'
import { getSupabaseClient, hasSupabaseEnv } from '../../lib/supabaseClient'
import {
  getQueueControlSettings,
  updateQueueControlSettings,
  callBackend,
  getBackendHealth,
  fetchPropertyParticipants,
  updateThreadState,
  fetchInboxThreadHydration,
} from '../../lib/api/backendClient'
import { commitDashboardMessages, patchDashboardThread } from '../../lib/data/dashboardEntityStore'
import { logRealtimePatchApplied } from '../../lib/data/dashboardDataLayer'
import { WatchlistProvider } from '../../lib/watchlistContext'
import { Icon } from '../../shared/icons'
import { NexusTopBar } from './components/NexusTopBar'
import { type CampaignControlDiagnostics, type QueueCommandCaps, type QueueCommandMode } from './components/QueueCommandCenter'
import { InboxSidebar } from './components/InboxSidebar'
import { InboxConversationTable, type ConversationTableSort } from './components/InboxConversationTable'
import { ChatThread, buildAdaptiveSuggestions } from './components/ChatThread'
import { Composer } from './components/Composer'
import { useMobileKeyboardInset, isKeyboardInsetOpen } from '../mobile/useMobileKeyboardInset'
import { ActiveProspectCard } from './components/ActiveProspectCard'
import {
  deriveOwnerMatchFlags,
  withThreadProspectDisplayName,
  type PropertyParticipant,
  type PropertyParticipantGraph,
} from './utils/participantLabels'
// ComposerTranslationBar is now inline inside Composer
import { IntelligencePanel } from './components/IntelligencePanel'
import { QueuePage } from '../../views/queue/QueuePage'
import { InboxCalendarView } from '../../views/calendar/InboxCalendarView'
import type { TemplateActionPayload } from './components/TemplatePopover'
import { InboxActivityPanel } from './components/InboxActivityPanel'
import type { MapStyleMode } from '../../views/map/InboxCommandMap'
import { MAP_VISUAL_PRESET_STORAGE_KEY, normalizeMapVisualPresetId } from '../../views/map/map-visual-presets'
import {
  applySubjectCoordinates,
  mergeThreadCoordinates,
  resolveSubjectPropertyId,
  threadNeedsCoordinates,
  threadRefKeys,
} from '../../domain/inbox/map-selection-sync'
import { fetchPropertyRecord } from '../../domain/comp-intelligence/property-record-loader'
import { InboxUtilityDrawer, MapDossierDrawer } from './components/InboxUtilityDrawer'
import { LiveCopilotChat } from '../copilot/components/LiveCopilotChat'
import { AdvancedFiltersModal } from './components/AdvancedFiltersModal'
import { InboxCommandPalette, type InboxCmd } from './InboxCommandPalette'
import { InboxSchedulePanel, type ScheduledTime } from './InboxSchedulePanel'
import { ThreadDebugModal } from './components/ThreadDebugModal'
import { useBreakpoint } from '../mobile/useBreakpoint'

import {
  clearPendingInboxDealIntelligence,
  OPEN_INBOX_DEAL_INTEL_EVENT,
  openInboxDealIntelligence,
  peekPendingInboxDealIntelligence,
  CLOSE_INBOX_DEAL_INTEL_EVENT,
  peekPendingInboxDealIntelligenceIdentity,
  clearPendingInboxDealIntelligenceIdentity,
  publishMobileInboxBadge,
  publishInboxDealIntelligenceShowing,
  OPEN_INBOX_THREAD_EVENT,
  peekPendingInboxThread,
  clearPendingInboxThread,
  openInboxThread,
} from '../mobile/mobile-inbox-bridge'
import { useDeckSubject } from '../desktop/workspace/deck-subject'
import { openApp } from '../desktop/workspace/workspace-store'
import { useLinkedProperty } from '../desktop/workspace/linked-property'
import { LinkedNotice } from '../desktop/workspace/LinkedNotice'
import type { LinkedApplyContext } from '../../domain/locator/linked-property-bus'
import { lookupThreadKeyForProperty, openLinkedThread } from './inbox-linked-open'
import { LCPaneLoading, lcConfirm, lcToast, useLcReducedMotion } from '../../shared/lc'
import { InboxDeskLedger, type BesideApp } from './desk/InboxDeskLedger'
import { DeskComposer } from './desk/DeskComposer'
import { lensDef, resolveDeskLens, splitAddress, type DeskLens } from './desk/ledger-model'
import { mergeQueueBubbles, queueRowToBubble, readReplyMarker, QUEUE_COLUMNS } from './desk/composer-phase'
import { clearRowArrival } from './desk/live-row-signals'
import { resolveInboxStageBadge } from './inbox-card-signals'
import ScheduledFollowupsPanel from './components/ScheduledFollowupsPanel'

import { EmailCommandCenter } from '../../views/email-command/EmailCommandCenter'
import WorkflowStudioV2 from '../../views/workflow-studio/v2/WorkflowStudioV2'
import { openSellerAutomationStudioFromEntity } from '../../views/workflow-studio/v2/workflow-studio-routing'
import {
  defaultBuyerMapFilters,
  useBuyerCommandData,
  type BuyerMapFilters,
} from '../../views/buyer-match/buyerCommandData'

import { translateText } from './translate.api'
import { buildThreadCommandIntel, type ThreadCommandIntel } from './ai-command-center'
import { buildAutonomousEngineModel, defaultAutonomyControlState, type AutonomyControlState } from './autonomy-engine'
import {
  closeMapMode,
  cycleInboxMode,
  cycleLeftPanelMode,
  cycleMapMode,
  cycleRightPanelMode,
  defaultInboxLayoutState,
  defaultMapSourceMode,
  getLayoutClassNames,
  layoutToastForState,
  openMapMode,
  resetLayoutMode,
  type ActiveOverlay,
  type InboxLayoutState,
  type MapSourceMode,
} from '../../domain/inbox/inbox-layout-state'
import { readPropertyLocator, setPropertyLocator, type PropertyLocator } from '../../domain/locator/property-locator'
import {
  buildContextFromActivityEvent,
  buildContextFromCalendarEvent,
  buildContextFromQueueItem,
  buildContextFromThread,
  type ActiveInboxContext,
  type InboxWorkspaceView,
  type SetActiveContextOptions,
} from './active-context'
import { EntityGraphWorkspace } from '../entity-graph/EntityGraphWorkspace'
import type { EntityGraphAction } from '../../domain/entity-graph/entity-graph.types'
import { routeEntityGraphAction } from '../../domain/entity-graph/entity-graph-route-actions'
import {
  activeInboxFromUniversalContext,
  EMPTY_UNIVERSAL_ENTITY_CONTEXT,
  mergeUniversalContexts,
  parseEntityGraphDeepLink,
  syncUniversalContextToUrl,
  universalContextFromActiveInbox,
} from '../../domain/entity-graph/universal-entity-context'
import type { UniversalEntityContext } from '../../domain/entity-graph/entity-graph.types'
import {
  patchUniversalEntityContextSnapshot,
  setUniversalEntityContextSnapshot,
  subscribeUniversalEntityContext,
} from '../../domain/entity-graph/universal-entity-context-store'
import {
  activeContextMatchesThread,
  dealContextFromActiveInbox,
  findThreadByRef,
  findThreadForActiveContext,
  hasEntityAnchor,
  resolveCanonicalWorkspaceContext,
  resolveInboxHighlightId,
  syncPayloadFromOpportunity,
  syncPayloadFromUniversal,
  threadStubFromActiveContext,
} from '../../domain/entity-graph/universal-sync'
import type { PipelineOpportunity } from '../../domain/pipeline/pipeline-opportunity.types'
import {
  applyInboxFilters,
  resolveThreadAddressLine,
  getAdvancedFilterOptions,
  getInboxViewCounts,
  getSavedPresetConfig,
  isSuppressedThread,
  resolveThreadPrimaryName,
  type ApplyInboxFiltersOptions,
  type InboxAdvancedFilters,
  type InboxSavedFilterPreset,
  type InboxStageSelectValue,
  type InboxViewSelectValue,
} from './inbox-ui-helpers'
import { buildConversationDecision } from '../../domain/inbox/inbox-decisioning'
import {
  clearAllAdvancedFilters,
  countActiveAdvancedFilters,
  hasActiveAdvancedFilters,
} from '../../domain/inbox/inbox-advanced-filter-engine'
import { buildInboxFilterChips, serializeInboxFiltersForServer } from '../../domain/inbox/inbox-filter-catalog-runtime'
import {
  getViewLayoutMode,
  resolveLayoutModeForPane,
  resolveMobileAwareLayoutMode,
  resolveWorkspaceFlexBases,
  resolveWorkspaceWidthLabels,
  type ViewWidthPercent,
} from '../../domain/inbox/view-layout'
import {
  createThreadSelectHandlers,
  executeThreadSelectFetches,
  planThreadSelect,
  resolveThreadCacheKey,
} from '../../domain/inbox/thread-select-orchestrator'
import {
  buildOptimisticOutboundMessage,
  buildOptimisticThreadPatch,
  mergeOptimisticPatches,
} from '../../domain/inbox/optimistic-thread-patch'
import {
  createIntervalScheduler,
  POLL_INTERVAL_SELECTED_MS,
  shouldRunSelectedThreadPoll,
} from '../../domain/inbox/inbox-poll-scheduler'
import {
  createRealtimeResubscribeTrigger,
  isDeadChannelStatus,
  realtimeRetryDelayMs,
} from '../../domain/inbox/inbox-realtime-sync'
import {
  getInboxProof,
  markDossierParallelStarted,
  markInboxNavigationStart,
  markInboxShellReady,
  markOptimisticPatch,
  markSelectedPollTick,
  markThreadSelectTelemetry,
  clearUncachedMessagesTelemetry,
  registerInboxProofDriveAction,
} from '../../domain/inbox/inbox-proof-bridge'

import './inbox-premium.css'
// inbox-rebuild-v2.css is merged into inbox-premium.css — do not re-import it
import './inbox-polish.css'
import './notification-hud.css'
import './inbox-density-25.css' // compact nx-row25 styles for rail25/review50 modes
import './inbox-elite-ui.css' // full-header gradient + category rail + four-zone rows
import './inbox-workspace-layout.css' // 25/50/75/100 workspace mode layout system
import '../../views/buyer-match/buyer-intel-upgrade.css'
import '../copilot/copilot-v2.css' // canonical copilot sheet (merged copilot/copilot.css)
import './conversation-redesign.css'
import './conversation-composer-premium.css'
import './conversation-header-timeline.css'
import './conversation-live.css'
// !! IMPORT ORDER LOCKED — nx-ui-foundation-final.css MUST remain the last CSS import here !!
// Mobile Inbox authority. Sits before nx-ui-foundation-final.css because
// RISK-013 (check-css-import-order.mjs) requires that file to be the last
// CSS import. Order is not load-bearing here: every rule is scoped
// html.is-mobile-layout (0,2,1+), which outranks the bare-class rules in
// the legacy sheets on specificity alone.
import './inbox-mobile-premium.css'
import './inbox-scheduled-panel.css'
// Mobile elite layer: material, type and motion for the phone Inbox,
// Conversation, Composer and their sheets. Scoped html.is-mobile-layout.
import './inbox-mobile-elite.css'
// Desktop: two-pane composition + calm material. Every rule is scoped
// html.is-desktop-modern and anchored on #nx-inbox-root, so it outranks the
// sheets above on specificity rather than on order (RISK-013 keeps the
// foundation sheet last).
import './inbox-desktop.css'
// RISK-013: nx-ui-foundation-final.css MUST remain the LAST css import.
import '../../styles/nx-ui-foundation-final.css'
import { GLOBAL_COMMAND_ACTION_EVENT, GLOBAL_COMMAND_CONTEXT_EVENT, GLOBAL_COMMAND_OPEN_EVENT, type CommandResult } from '../../domain/command-center/command.types'
import { useInboxTopSearch } from '../command-center/useInboxTopSearch'
import { saveRecentCommandLocation } from '../command-center/providers/locationCommandProvider'
import { applyThemeToDOM, loadSettings, resolveDataThemeAttr, subscribeSettings, updateSetting, type AccentPalette } from '../../shared/settings'
import type { NexusGlobalThemeId } from '../../domain/theme/nexusThemes'

/** Healthy-state read of the open conversation (silent CDC outage net). */
const SELECTED_THREAD_SAFETY_POLL_MS = 60_000

const CompIntelligenceWorkspace = lazy(() => import('../../views/comp-intelligence/CompIntelligenceWorkspace').then((m) => ({ default: m.default })))
// DEV: Comp Intelligence V4 rebuild is the DEFAULT in dev. Opt OUT (old workspace)
// with localStorage 'nx.comp.v4' = '0'. Production (DEV false) always uses the old one.
const BuyerMatchWorkspace = lazy(() => import('./components/BuyerMatchWorkspace').then((m) => ({ default: m.BuyerMatchWorkspace })))
const PipelineWorkspace = lazy(() => import('../../views/pipeline/PipelineWorkspace').then((m) => ({ default: m.PipelineWorkspace })))
const MetricsWarRoom = lazy(() => import('./components/MetricsWarRoom').then((m) => ({ default: m.MetricsWarRoom })))
const AnalyticsSurface = lazy(() => import('../../views/analytics/performance/AnalyticsSurface').then((m) => ({ default: m.AnalyticsSurface })))
const CalendarSurface = lazy(() => import('../../views/calendar/timeline/CalendarSurface').then((m) => ({ default: m.CalendarSurface })))
const InboxCommandMap = lazy(() => import('../../views/map/InboxCommandMap').then((m) => ({ default: m.InboxCommandMap })))
const InboxCampaignView = lazy(() => import('../../views/campaign-command/InboxCampaignView').then((m) => ({ default: m.InboxCampaignView })))
const ClosingDeskView = lazy(() => import('../../views/closing-desk/ClosingDeskView').then((m) => ({ default: m.ClosingDeskView })))

const EMPTY_DESK_MESSAGES: ThreadMessage[] = []
const EMPTY_DESK_STATUSES: Record<string, string> = {}

// Desktop: one quiet loading plane (was a centred spinner + "Loading
// workspace…" stacked in front of Map and Calendar). Phones keep theirs.
const WorkspaceSuspense = ({ children }: { children: ReactNode }) => {
  const { isPhone } = useBreakpoint()
  return (
    <Suspense fallback={isPhone ? <div className="nx-workspace-surface__loading">Loading workspace…</div> : <LCPaneLoading layout="board" label="Loading workspace" />}>
      {children}
    </Suspense>
  )
}

const cls = (...tokens: Array<string | false | null | undefined>) =>
  tokens.filter(Boolean).join(' ')

function resolveMessageCacheKeyForThread(
  thread: InboxWorkflowThread | null | undefined,
  fallbackId = '',
): string {
  return resolveThreadCacheKey(thread, fallbackId, thread ? getConversationThreadIdForThread(thread) : null)
}
const LANGUAGE_LABELS: Record<string, string> = {
  en: 'English',
  es: 'Spanish',
  fr: 'French',
  pt: 'Portuguese',
  it: 'Italian',
  de: 'German',
  ru: 'Russian',
  zh: 'Chinese',
  ja: 'Japanese',
  ko: 'Korean',
  vi: 'Vietnamese',
  so: 'Somali',
  hmn: 'Hmong',
  om: 'Oromo',
  am: 'Amharic',
  ar: 'Arabic',
  tl: 'Tagalog',
  ht: 'Haitian Creole',
  pl: 'Polish',
  uk: 'Ukrainian',
  hi: 'Hindi',
  ur: 'Urdu',
  bn: 'Bengali',
  fa: 'Persian',
  tr: 'Turkish',
  sw: 'Swahili',
  km: 'Khmer',
  lo: 'Lao',
  th: 'Thai',
  ne: 'Nepali',
  my: 'Burmese',
  el: 'Greek',
  he: 'Hebrew',
  ro: 'Romanian',
  nl: 'Dutch',
}

/** Classifier language names ("Somali", "Mandarin") → the codes the translator takes. */
const LANGUAGE_NAME_TO_CODE: Record<string, string> = {
  ...Object.fromEntries(Object.entries(LANGUAGE_LABELS).map(([code, label]) => [label.toLowerCase(), code])),
  mandarin: 'zh', cantonese: 'zh', farsi: 'fa', filipino: 'tl', creole: 'ht', 'haitian': 'ht',
}

type ThreadTranslateViewMode = 'original' | 'translated'
type TableDensityMode = 'comfortable' | 'compact' | 'ultra_compact'
const DEFAULT_QUEUE_COMMAND_CAPS: QueueCommandCaps = {
  sends_per_run: 10,
  auto_replies_per_run: 10,
  followups_per_run: 25,
  first_touches_per_run: 25,
  max_per_number_per_day: 40,
  max_per_market_per_hour: 75,
}

const normalizeLanguageCode = (value: unknown): string | null => {
  if (typeof value !== 'string') return null
  const cleaned = value.trim().toLowerCase().replace('_', '-')
  if (!cleaned || cleaned === 'unknown' || cleaned === 'und') return null
  if (cleaned.startsWith('english')) return 'en'
  if (cleaned.startsWith('spanish')) return 'es'
  if (LANGUAGE_NAME_TO_CODE[cleaned]) return LANGUAGE_NAME_TO_CODE[cleaned]
  const firstWord = cleaned.split(/[\s(]/)[0]
  if (LANGUAGE_NAME_TO_CODE[firstWord]) return LANGUAGE_NAME_TO_CODE[firstWord]
  // A code already ("so", "vi", "zh-cn"); anything else is not a language we can target.
  return /^[a-z]{2,3}(-[a-z0-9]{2,4})?$/.test(cleaned) ? cleaned : null
}

const languageLabelFor = (languageCode: string | null): string => {
  if (!languageCode) return 'Unknown'
  const baseCode = languageCode.split('-')[0]
  return LANGUAGE_LABELS[baseCode] ?? languageCode.toUpperCase()
}

const isEnglishLanguage = (languageCode: string | null): boolean => {
  if (!languageCode) return false
  return languageCode.startsWith('en')
}

const WORKSPACE_VIEW_OPTIONS: Array<{ key: InboxWorkspaceView; label: string; description: string }> = [
  { key: 'thread', label: 'Inbox', description: 'Acquisition thread rail with priority buckets and live sellers.' },
  { key: 'sms_thread', label: 'Conversation View', description: 'Full seller conversation with quick actions and composer.' },
  { key: 'list', label: 'List View', description: 'Dense sortable thread list across the acquisition inbox.' },
  { key: 'entity_graph', label: 'Entity Graph', description: 'Universal entity selector across properties, owners, people, and contact methods.' },
  { key: 'deal_intelligence', label: 'Deal Intelligence', description: 'Full-screen seller, property, offer, and timeline intelligence.' },
  { key: 'closing_desk', label: 'Closing Desk', description: 'Offers, contracts, title, escrow, and signature timelines.' },
  { key: 'command_map', label: 'Command Map View', description: 'Cinematic acquisition map with ticker, pins, and live activity.' },
  { key: 'pipeline', label: 'Pipeline View', description: 'Stage-based command kanban for the active pipeline.' },
  { key: 'queue', label: 'Queue View', description: 'Outbound, follow-up, and delivery execution status.' },
  { key: 'calendar', label: 'Calendar View', description: 'Follow-ups, deadlines, queued sends, and contract timing.' },
  { key: 'metrics', label: 'Metrics View', description: 'Inbox KPI command center with automation and reply health.' },
  { key: 'comp_intelligence', label: 'Comp Intelligence View', description: 'Subject property, ARV, offer range, and comp signals.' },
  { key: 'buyer_match', label: 'Buyer Match View', description: 'Buyer demand, dispo fit, and buyer-match readiness.' },
  { key: 'campaigns', label: 'Campaign Command', description: 'SMS campaign intelligence, targets, and send performance.' },
  { key: 'email', label: 'Email Command', description: 'Brevo email records, inbox, composer, templates, and provider health.' },
  { key: 'workflow_studio', label: 'Workflow Studio', description: 'Workflow definitions, template variants, sender pools, and dry-run previews.' },
]

type NexusWorkspaceKey =
  | 'deal_desk'
  | 'command_center'
  | 'comping'
  | 'buyer_match_desk'
  | 'pipeline_flow'
  | 'queue_control'
  | 'market_command'
  | 'closing_desk'
  | 'ops_monitor'

type WorkspaceStatus = 'ready' | 'coming_soon' | 'backend_not_ready'

type NexusWorkspacePreset = {
  key: NexusWorkspaceKey
  label: string
  description: string
  status: WorkspaceStatus
  views: InboxWorkspaceView[]
  widths: Partial<Record<InboxWorkspaceView, ViewWidthPercent>>
}

const NEXUS_WORKSPACE_PRESETS: NexusWorkspacePreset[] = [
  {
    key: 'deal_desk',
    label: 'Deal Desk',
    description: 'Inbox · Conversation · Deal Intelligence',
    status: 'ready',
    views: ['thread', 'sms_thread', 'deal_intelligence'],
    widths: { thread: '25', sms_thread: '50', deal_intelligence: '25' },
  },
  {
    key: 'command_center',
    label: 'Command Center',
    description: 'Status · Queue · Inbox · Incidents',
    status: 'backend_not_ready',
    views: ['queue', 'thread'],
    widths: { queue: '50', thread: '50' },
  },
  {
    key: 'comping',
    label: 'Comping',
    description: 'Comps · Map · Offer Stack',
    status: 'ready',
    views: ['comp_intelligence', 'command_map', 'deal_intelligence'],
    widths: { comp_intelligence: '50', command_map: '25', deal_intelligence: '25' },
  },
  {
    key: 'buyer_match_desk',
    label: 'Buyer Match Desk',
    description: 'Buyers · Deal Intelligence · Conversation',
    status: 'ready',
    views: ['buyer_match', 'deal_intelligence', 'sms_thread'],
    widths: { buyer_match: '50', deal_intelligence: '25', sms_thread: '25' },
  },
  {
    key: 'pipeline_flow',
    label: 'Pipeline Flow',
    description: 'Stages · Calendar · Tasks',
    status: 'ready',
    views: ['pipeline', 'calendar'],
    widths: { pipeline: '75', calendar: '25' },
  },
  {
    key: 'queue_control',
    label: 'Queue Control',
    description: 'Scheduled · Failed · Blocked',
    status: 'ready',
    views: ['queue', 'metrics'],
    widths: { queue: '50', metrics: '50' },
  },
  {
    key: 'market_command',
    label: 'Market Command',
    description: 'Map · Markets · Routing',
    status: 'ready',
    views: ['command_map', 'metrics', 'queue'],
    widths: { command_map: '50', metrics: '25', queue: '25' },
  },
  {
    key: 'closing_desk',
    label: 'Closing Desk',
    description: 'Stages 6–10 · contract through close',
    status: 'ready',
    views: ['closing_desk'],
    widths: { closing_desk: '100' },
  },
  {
    key: 'ops_monitor',
    label: 'Ops Monitor',
    description: 'Analytics · Activity · Alerts',
    status: 'backend_not_ready',
    views: ['metrics', 'queue'],
    widths: { metrics: '50', queue: '50' },
  },
]

const WORKSPACE_VIEW_MENU_OPTIONS: Array<{
  key: string
  label: string
  description: string
  status?: 'coming_soon' | 'backend_not_ready'
}> = [
  { key: 'thread', label: 'Inbox', description: 'Seller inbox rail and triage controls.' },
  { key: 'sms_thread', label: 'Conversation', description: 'Focus the active seller thread conversation.' },
  { key: 'deal_intelligence', label: 'Deal Intelligence', description: 'Seller + property intelligence panel.' },
  { key: 'comp_intelligence', label: 'Comp Intelligence', description: 'Comps, ARV, underwriting, and offer structure.' },
  { key: 'buyer_match', label: 'Buyer Match', description: 'Buyer-fit, demand score, and dispo matching.' },
  { key: 'queue', label: 'Queue', description: 'Queue execution and delivery status.' },
  { key: 'pipeline', label: 'Pipeline', description: 'Stage flow and deal movement.' },
  { key: 'calendar', label: 'Calendar', description: 'Follow-up schedule and event timeline.' },
  { key: 'list', label: 'List', description: 'Dense sortable thread command list.' },
  { key: 'entity_graph', label: 'Entity Graph', description: 'Universal entity search, dossier, and relationship selector.' },
  { key: 'command_map', label: 'Map', description: 'Command map for market and routing context.' },
  { key: 'analytics', label: 'Analytics', description: 'Operational KPI and analytics modules.' },
  { key: 'closing_desk', label: 'Closing Desk', description: 'Post-contract lifecycle command center — title, disposition, and close readiness.' },
  { key: 'campaigns', label: 'Campaign Command', description: 'SMS campaign intelligence, targets, and send performance.' },
  { key: 'email', label: 'Email Command', description: 'Brevo email records, inbox, composer, templates, and provider health.' },
  { key: 'workflow_studio', label: 'Workflow Studio', description: 'Workflow definitions, template variants, sender pools, and dry-run previews.' },
]

const MAX_TOGGLED_VIEWS = 4
const DEFAULT_WORKSPACE_VIEWS: InboxWorkspaceView[] = ['thread', 'sms_thread', 'deal_intelligence']
const DEFAULT_WORKSPACE_WIDTHS: Partial<Record<InboxWorkspaceView, ViewWidthPercent>> = {
  thread: '25',
  sms_thread: '50',
  deal_intelligence: '25',
}

const sumWidths = (values: ViewWidthPercent[]) => values.reduce((total, value) => total + Number(value), 0)
const cloneDefaultWorkspaceViews = (): InboxWorkspaceView[] => [...DEFAULT_WORKSPACE_VIEWS]
const cloneDefaultWorkspaceWidths = (): Partial<Record<InboxWorkspaceView, ViewWidthPercent>> => ({ ...DEFAULT_WORKSPACE_WIDTHS })

type InboxRouteMode = 'workspace' | 'fullscreen'

type InboxPageProps = {
  initialWorkspaceView?: InboxWorkspaceView
  routeMode?: InboxRouteMode
}

const resolveRouteEntryView = (
  routeMode: InboxRouteMode,
  initialWorkspaceView?: InboxWorkspaceView,
): InboxWorkspaceView | undefined => {
  if (routeMode !== 'fullscreen') return initialWorkspaceView
  return initialWorkspaceView ?? 'thread'
}

const getInitialWorkspaceViews = (
  initialWorkspaceView?: InboxWorkspaceView,
  routeMode: InboxRouteMode = 'workspace',
): InboxWorkspaceView[] => {
  const entryView = resolveRouteEntryView(routeMode, initialWorkspaceView)
  if (entryView) return [entryView]
  return cloneDefaultWorkspaceViews()
}

const DEFAULT_WORKSPACE_KEY: NexusWorkspaceKey = 'deal_desk'
const WORKSPACE_VIEWS_STORAGE_KEY = 'nx.inbox.workspace-views-by-key'
const DEAL_DESK_LAYOUT_VERSION = 'v3'
const DEAL_DESK_LAYOUT_VERSION_KEY = 'nx.inbox.deal-desk-layout-version'
const isDefaultWorkspaceSet = (views: InboxWorkspaceView[]) =>
  views.length === DEFAULT_WORKSPACE_VIEWS.length &&
  DEFAULT_WORKSPACE_VIEWS.every((view) => views.includes(view))

/** Full (100%) is session-only — never restore a lone view that hides the inbox rail. */
const normalizePersistedWorkspaceViews = (
  workspaceKey: NexusWorkspaceKey,
  views: InboxWorkspaceView[],
): InboxWorkspaceView[] => {
  if (workspaceKey === DEFAULT_WORKSPACE_KEY && views.length === 1) {
    return cloneDefaultWorkspaceViews()
  }
  if (workspaceKey === DEFAULT_WORKSPACE_KEY && isDefaultWorkspaceSet(views)) {
    return cloneDefaultWorkspaceViews()
  }
  return views
}

const loadPersistedWorkspaceViews = (
  initialWorkspaceView?: InboxWorkspaceView,
  routeMode: InboxRouteMode = 'workspace',
): InboxWorkspaceView[] => {
  const entryView = resolveRouteEntryView(routeMode, initialWorkspaceView)
  if (entryView) return [entryView]

  try {
    const workspaceKey = window.localStorage.getItem('nx.inbox.selected-workspace') as NexusWorkspaceKey | null
    const raw = window.localStorage.getItem(WORKSPACE_VIEWS_STORAGE_KEY)
    if (workspaceKey && raw) {
      const parsed = JSON.parse(raw) as Partial<Record<NexusWorkspaceKey, InboxWorkspaceView[]>>
      const saved = parsed[workspaceKey]
      if (Array.isArray(saved) && saved.length > 0) {
        const restored = saved.filter((view) => WORKSPACE_VIEW_OPTIONS.some((opt) => opt.key === view)) as InboxWorkspaceView[]
        if (restored.length > 0) {
          return normalizePersistedWorkspaceViews(workspaceKey, restored)
        }
      }
    }
  } catch {}

  return getInitialWorkspaceViews(initialWorkspaceView, routeMode)
}

const stripDefaultDealDeskWidthOverrides = (
  overrides: Partial<Record<InboxWorkspaceView, ViewWidthPercent>>,
): Partial<Record<InboxWorkspaceView, ViewWidthPercent>> =>
  Object.fromEntries(
    Object.entries(overrides).filter(([view, value]) => {
      const workspaceView = view as InboxWorkspaceView
      return DEFAULT_WORKSPACE_WIDTHS[workspaceView] !== value
    }),
  ) as Partial<Record<InboxWorkspaceView, ViewWidthPercent>>

const sanitizeWorkspaceWidthOverrides = (
  views: InboxWorkspaceView[],
  overrides: Partial<Record<InboxWorkspaceView, ViewWidthPercent>>,
): Partial<Record<InboxWorkspaceView, ViewWidthPercent>> => {
  if (views.length === 0 || views.length === 1) return {}

  const next = Object.fromEntries(
    Object.entries(overrides).filter(([view, value]) => views.includes(view as InboxWorkspaceView) && value),
  ) as Partial<Record<InboxWorkspaceView, ViewWidthPercent>>

  if (isDefaultWorkspaceSet(views)) return stripDefaultDealDeskWidthOverrides(next)

  const values = views.map((view) => next[view]).filter(Boolean) as ViewWidthPercent[]
  if (views.length === 2) {
    if (values.length === 1) return next
    return values.length === 2 && sumWidths(values) === 100 ? next : {}
  }
  if (views.length === 3) {
    return next
  }
  if (views.length === 4) {
    return next
  }
  return {}
}

const resolvePresetWidthOverrides = (
  views: InboxWorkspaceView[],
  presetWidths: Partial<Record<InboxWorkspaceView, ViewWidthPercent>>,
): Partial<Record<InboxWorkspaceView, ViewWidthPercent>> => {
  if (isDefaultWorkspaceSet(views)) return {}
  return sanitizeWorkspaceWidthOverrides(views, { ...presetWidths })
}

const loadPersistedWorkspaceWidthOverrides = (
  views: InboxWorkspaceView[],
): Partial<Record<InboxWorkspaceView, ViewWidthPercent>> => {
  try {
    const raw = window.localStorage.getItem('nx.inbox.workspace-width-overrides')
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Partial<Record<InboxWorkspaceView, ViewWidthPercent>>
    return sanitizeWorkspaceWidthOverrides(views, parsed)
  } catch {
    return {}
  }
}

const computeWorkspaceFlexBases = (
  views: InboxWorkspaceView[],
  overrides: Partial<Record<InboxWorkspaceView, ViewWidthPercent>>,
) => resolveWorkspaceFlexBases(views, overrides, {
  isDefaultSet: isDefaultWorkspaceSet,
  defaultWidths: cloneDefaultWorkspaceWidths(),
})

const computeWorkspaceWidths = (
  views: InboxWorkspaceView[],
  overrides: Partial<Record<InboxWorkspaceView, ViewWidthPercent>>,
): Partial<Record<InboxWorkspaceView, ViewWidthPercent>> =>
  resolveWorkspaceWidthLabels(views, overrides, computeWorkspaceFlexBases(views, overrides))

const queueModeFromControl = (diagnostics?: CampaignControlDiagnostics | null): QueueCommandMode => {
  const campaignMode = String(diagnostics?.campaign_mode || '').toLowerCase()
  const processorMode = String(diagnostics?.queue_processor_mode || '').toLowerCase()
  if (campaignMode === 'paused' || processorMode === 'off' || processorMode === 'paused') return 'paused'
  if (campaignMode === 'live_limited' || processorMode === 'live' || processorMode === 'automatic') return 'automatic'
  return 'assisted'
}

export default function InboxPage({ initialWorkspaceView, routeMode = 'workspace' }: InboxPageProps = {}) {
  useEffect(() => {
    markInboxNavigationStart()
  }, [])

  const isRouteFullscreen = routeMode === 'fullscreen'
  const [messagesLoading, setMessagesLoading] = useState(false)
  const [messageRefetchKey, setMessageRefetchKey] = useState(0)
  const [messageFetchDegraded, setMessageFetchDegraded] = useState(false)
  const {
    data,
    loading: _dataLoading,
    refresh: refreshInbox,
    refreshCounts: refreshInboxCounts,
    loadMore,
    recentlyUpdatedThreadIds,
    hideThreadLocally,
    unhideThreadLocally,
    sourceMode,
    setSourceMode
  } = useInboxData({ paused: messagesLoading })
  // Read by the selected-thread realtime effect without re-subscribing on
  // every connection-state flip.
  const connectionStateRef = useRef(data.connectionState)
  useEffect(() => {
    connectionStateRef.current = data.connectionState
  }, [data.connectionState])
  useEffect(() => {
    publishMobileInboxBadge(data.unreadCount ?? 0)
  }, [data.unreadCount])
  const { user, loading: authLoading, signOut } = useAuth()
  const { isMobile, isModernDesktop } = useBreakpoint()
  // Published by the composer's own subscription; read here so the Active
  // Prospect card can collapse to an identity strip while the operator types.
  const keyboardInset = useMobileKeyboardInset(isMobile)
  const keyboardOpen = isMobile && isKeyboardInsetOpen(keyboardInset)
  const DEV = Boolean(import.meta.env.DEV)
  /**
   * N.1 — the one writable Deal Desk selection source (DD-018).
   *
   * `selectedId` / `selectedThreadKey` below are DERIVED read-only projections of this
   * hook. `layoutState.selectedThreadId` is no longer written at all (it was never read).
   * `activeContext` / `previewContext` / `universalEntityContext` remain routing context —
   * they anchor a selection through `dealDeskSelection.selectFromExternalContext`, but no
   * longer independently decide which thread is selected.
   */
  const dealDeskSelection = useDealDeskSelection<InboxWorkflowThread>('all_messages')
  // Destructured so effects and callbacks depend on the individually stable actions
  // rather than on the hook object, whose identity changes with the selection state.
  const {
    selectionKey: canonicalSelectionKey,
    selectionVersion,
    selectedId,
    bucketTransitionPending,
    guard: selectionGuard,
    selectThread,
    selectFromExternalContext,
    clearSelection: clearThreadSelection,
    requestBucket,
    reconcileList,
    rememberThread,
    resolveRememberedThread,
  } = dealDeskSelection
  const [activeContext, setActiveContextState] = useState<ActiveInboxContext>({ sourceView: 'inbox' })
  const [previewContext, setPreviewContext] = useState<ActiveInboxContext | null>(null)
  const effectiveActiveContext = previewContext ?? activeContext
  const [universalEntityContext, setUniversalEntityContext] = useState<UniversalEntityContext>(() => {
    const deepLink = typeof window !== 'undefined' ? parseEntityGraphDeepLink(window.location.pathname) : null
    return deepLink ?? EMPTY_UNIVERSAL_ENTITY_CONTEXT
  })
  const [stageFilter, setStageFilter] = useState<InboxStageSelectValue>('all_stages')
  const [viewFilter, setViewFilter] = useState<InboxViewSelectValue>('all_messages' as any)
  const [savedPreset, setSavedPreset] = useState<InboxSavedFilterPreset>('my_priority')
  const [advancedFilters, setAdvancedFilters] = useState<InboxAdvancedFilters>({ outOfStateOwner: 'all' })
  const [rightViewFilter, setRightViewFilter] = useState<InboxViewSelectValue>('new_replies')
  const [rightSavedPreset, setRightSavedPreset] = useState<InboxSavedFilterPreset>('new_inbounds')
  const [selectedWorkspaceKey, setSelectedWorkspaceKey] = useState<NexusWorkspaceKey>(DEFAULT_WORKSPACE_KEY)
  const [selectedWorkspaceViews, setSelectedWorkspaceViews] = useState<InboxWorkspaceView[]>(() =>
    loadPersistedWorkspaceViews(initialWorkspaceView, routeMode),
  )
  const [workspaceWidthOverrides, setWorkspaceWidthOverrides] = useState<Partial<Record<InboxWorkspaceView, ViewWidthPercent>>>(() =>
    loadPersistedWorkspaceWidthOverrides(loadPersistedWorkspaceViews(initialWorkspaceView, routeMode)),
  )
  const workspaceWidthsPersistReadyRef = useRef(false)
  const [tableSort, setTableSort] = useState<ConversationTableSort>('last_activity_desc')
  const [tableDensity, setTableDensity] = useState<TableDensityMode>('compact')
  const [searchQuery, setSearchQuery] = useState('')
  const [sidebarListScrollOffset, setSidebarListScrollOffset] = useState(0)
  const [topSearchQuery, setTopSearchQuery] = useState('')
  const [buyerFilters, setBuyerFilters] = useState<BuyerMapFilters>(defaultBuyerMapFilters)
  const [selectedBuyerKey, setSelectedBuyerKey] = useState<string | null>(null)
  /**
   * Composer continuity. `draftText` used to be one shared string for the whole workspace,
   * so unsent text written for thread A stayed in the box when the operator moved to
   * thread B. Drafts are now persisted per canonical thread id and restored on an
   * intentional selection change; no poll, realtime patch, bucket request or panel refresh
   * touches them, and nothing here ever sends or silently discards one.
   */
  const draftStoreRef = useRef(createComposerDraftStore())
  const draftThreadKeyRef = useRef<string | null>(null)
  const [draftText, setDraftTextState] = useState('')
  const setDraftText = useCallback((next: string) => {
    setDraftTextState(next)
    draftStoreRef.current.write(draftThreadKeyRef.current, next)
  }, [])
  // Unsent drafts (in any thread, not only the visible one) block a stale-deploy auto-reload.
  useEffect(() => registerUnsavedInputProbe(() => draftStoreRef.current.size() > 0), [])
  const [selectedMessages, setSelectedMessages] = useState<ThreadMessage[]>([])
  const [hasOlderMessages, setHasOlderMessages] = useState(false)
  const [olderMessagesLoading, setOlderMessagesLoading] = useState(false)
  const [pendingMessagesByThread, setPendingMessagesByThread] = useState<Record<string, ThreadMessage[]>>({})
  const [visibleThreadCount, setVisibleThreadCount] = useState(1000)
  const [mapSourceMode, setMapSourceMode] = useState<MapSourceMode>(defaultMapSourceMode)
  const [commandMapTheme, setCommandMapTheme] = useState<MapStyleMode>(() => {
    if (typeof window === 'undefined') return 'dark_ops'
    return normalizeMapVisualPresetId(window.localStorage.getItem(MAP_VISUAL_PRESET_STORAGE_KEY))
  })
  const [commandMapMarket, setCommandMapMarket] = useState('')

  const [threadContext, setThreadContext] = useState<ThreadContext | null>(null)
  const [propertyParticipants, setPropertyParticipants] = useState<PropertyParticipant[]>([])
  const [propertyParticipantsLoading, setPropertyParticipantsLoading] = useState(false)
  const [selectedParticipant, setSelectedParticipant] = useState<PropertyParticipant | null>(null)
  const [masterOwnerHouseholdLabel, setMasterOwnerHouseholdLabel] = useState<string | null>(null)
  const [nextEligibleContact, setNextEligibleContact] = useState<PropertyParticipant | null>(null)
  const [threadIntelligence, setThreadIntelligence] = useState<ThreadIntelligenceRecord | null>(null)
  const [dealContext, setDealContext] = useState<DealContext | null>(null)
  const [queueProcessorHealth, setQueueProcessorHealth] = useState<QueueProcessorHealth | null>(null)
  const [queueProcessorHealthLoading, setQueueProcessorHealthLoading] = useState(false)
  const [activeNexusThemeId, setActiveNexusThemeId] = useState<NexusGlobalThemeId>(() => {
    const initial = resolveDataThemeAttr(loadSettings().nexusTheme)
    return (initial as NexusGlobalThemeId) || 'dark'
  })
  const [activeAccentPalette, setActiveAccentPalette] = useState<AccentPalette>(() => loadSettings().accentPalette)
  const [queueCommandMode, setQueueCommandMode] = useState<QueueCommandMode>('paused')
  const [queueCommandCaps, setQueueCommandCaps] = useState<QueueCommandCaps>(DEFAULT_QUEUE_COMMAND_CAPS)
  const [queueCommandActionLoading, setQueueCommandActionLoading] = useState<string | null>(null)
  const [queueControlDiagnostics, setQueueControlDiagnostics] = useState<CampaignControlDiagnostics | null>(null)
  const [contextLoading, setContextLoading] = useState(false)
  const heavyLoadPaused = _dataLoading || messagesLoading
  const [threadViewMode, setThreadViewMode] = useState<ThreadTranslateViewMode>('original')
  const [threadTranslations, setThreadTranslations] = useState<Record<string, string>>({})
  const [detectedThreadLanguage, setDetectedThreadLanguage] = useState<string | null>(null)
  const [threadTranslationLoading, setThreadTranslationLoading] = useState(false)
  const [draftTranslationLoading, setDraftTranslationLoading] = useState(false)
  const [commandOpen, setCommandOpen] = useState(false)
  const [schedulePanelOpen, setSchedulePanelOpen] = useState(false)
  const [scheduledTime, setScheduledTime] = useState<ScheduledTime | null>(null)
  const [scheduledTemplatePayload, setScheduledTemplatePayload] = useState<TemplateActionPayload | null>(null)
  // translate panel is now local to Composer; showTranslation drives nothing
  const [layoutState, setLayoutState] = useState<InboxLayoutState>(() => ({
    ...defaultInboxLayoutState,
    theme: resolveDataThemeAttr(loadSettings().nexusTheme) === 'light' ? 'light' : 'dark',
  }))
  const [dossierFull, setDossierFull] = useState(false)
  const [optimisticPatches, setOptimisticPatches] = useState<Record<string, Partial<InboxWorkflowThread>>>({})


  // Tracks whether the live inbox has resolved at least once — gates heavy background queries.
  const backgroundBootstrapStartedRef = useRef(false)
  const selectedWorkspaceViewsRef = useRef(selectedWorkspaceViews)
  const healthIntervalRef = useRef<number | null>(null)
  const autonomyIntervalRef = useRef<number | null>(null)

  useEffect(() => {
    selectedWorkspaceViewsRef.current = selectedWorkspaceViews
  }, [selectedWorkspaceViews])
  // Stable ref to selected thread — lets message effect depend on key (string) not object reference
  const selectedRef = useRef<InboxWorkflowThread | null>(null)
  // `selectedThreadFallbackRef` is gone — the last-known thread object per selection key
  // now lives in `useDealDeskSelection` (DD-018).
  // Latest-render mirrors for values the hydration effect reads outside its dep list.
  const showGlobalEmptyWorkspaceRef = useRef(false)
  const effectiveActiveContextRef = useRef<ActiveInboxContext>({ sourceView: 'inbox' })
  const publishingUniversalRef = useRef(false)
  const [isSending, setIsSending] = useState(false)
  const [debugModalOpen, setDebugModalOpen] = useState(false)
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false)
  const [mobileIntelOpen, setMobileIntelOpen] = useState(false)
  /** Portrait mobile: thread pane only after explicit row tap — not auto-select. */
  const [mobileThreadOpen, setMobileThreadOpen] = useState(false)
  const isMobileInboxShell = isMobile && routeMode === 'workspace'
  /**
   * INBOX DESKTOP 4.0 — the desktop Inbox app (not the phone, and not the Map /
   * Pipeline / Calendar / Analytics hosts of this component). Every desk
   * behaviour below is gated on this.
   */
  const isDeskInbox = isModernDesktop && routeMode === 'workspace'
  const deskModeRef = useRef(isDeskInbox)

  const [queueModel, setQueueModel] = useState<QueueModel | null>(null)
  const [templateInventory, setTemplateInventory] = useState<SmsTemplate[]>([])
  const [activityFeed, setActivityFeed] = useState<InboxActivityEvent[]>([])
  const [autonomyControls, setAutonomyControls] = useState<AutonomyControlState>(defaultAutonomyControlState)
  const messageCacheRef = useRef<Record<string, ThreadMessage[]>>({})
  const dealContextCacheRef = useRef<Record<string, DealContext>>({})
  const optimisticMessageMapRef = useRef<Map<string, string>>(new Map()) // clientSendId → optimisticMessage.id
  const sendInFlightRef = useRef(false) // one send at a time, before React re-renders
  const inFlightSendMapRef = useRef<Set<string>>(new Set()) // clientSendIds currently in-flight
  const prevThreadsRef = useRef<InboxWorkflowThread[]>([])
  useEffect(() => {

  }, [initialWorkspaceView])

  const rawThreads = useMemo(() => (data.threads ?? []).map(toWorkflowThread), [data.threads])
  const threads = useMemo(
    () => mergeOptimisticPatches(rawThreads, optimisticPatches),
    [rawThreads, optimisticPatches],
  )

  // O(1) lookups — replaces threads.find() in the hot selected-thread path
  const threadById = useMemo(
    () => new Map(threads.map((t) => [t.id, t])),
    [threads],
  )
  // NOTE: the former `threadByKey` map (conversation id + threadKey + id all pointing at
  // the same row) is gone. Its only consumer was the multi-representation `selected` memo;
  // lookups now go through `threadBySelectionKey`, keyed by the one canonical key.

  // Phase 2 trace — log whether the thread array reference is stable across refreshes
  useEffect(() => {
    const stable = threads === prevThreadsRef.current
    if (isInboxDebugEnabled()) {
      console.log('[THREADS_CHANGED]', { stable, length: threads.length })
    }
    prevThreadsRef.current = threads
  }, [threads])

  const mapThreads = useMemo(() => {
    const pins = data.mapPins ?? []
    if (pins.length === 0) return threads

    const pinByRef = new Map<string, (typeof pins)[number]>()
    for (const pin of pins) {
      for (const ref of [pin.threadKey, pin.id, pin.propertyId].map((value) => String(value ?? '').trim()).filter(Boolean)) {
        if (!pinByRef.has(ref)) pinByRef.set(ref, pin)
      }
    }

    const resolvePin = (thread: InboxWorkflowThread) => {
      for (const key of threadRefKeys(thread)) {
        const pin = pinByRef.get(key)
        if (pin) return pin
      }
      return undefined
    }

    return threads.map((thread) => {
      const pin = resolvePin(thread)
      if (!pin) return thread
      return {
        ...thread,
        lat: pin.lat,
        lng: pin.lng,
        latitude: pin.lat,
        longitude: pin.lng,
        propertyAddress: thread.propertyAddress || pin.propertyAddress,
        latestMessageBody: thread.latestMessageBody || pin.latestMessageBody,
        streetview_image: (thread as any).streetview_image || null,
        map_image: (thread as any).map_image || null,
        satellite_image: (thread as any).satellite_image || null,
      }
    })
  }, [data.mapPins, threads])

  void useMemo(() => getAdvancedFilterOptions(threads), [threads])
  const decisions = useMemo(
    () => new Map(threads.map((thread) => [thread.id, buildConversationDecision(thread)])),
    [threads],
  )

  const viewCounts = useMemo(() => {
    const safeRate = (numerator: number, denominator: number): number | null => {
      if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null
      const rate = (numerator / denominator) * 100
      if (!Number.isFinite(rate) || rate < 0 || rate > 100) return null
      return Math.round(rate)
    }
    const local = getInboxViewCounts(threads)
    const storeCounts = data.counts ?? {}
    const readStoreCount = (key: string): number | undefined => {
      const value = storeCounts[key]
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
    }
    const hasStoreCount = (key: string): boolean => readStoreCount(key) !== undefined
    const storeHasAnyCounts = Object.keys(storeCounts).some(hasStoreCount)
    const now = new Date()
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
    const sentToday = threads.filter((thread) => {
      const ts = new Date(thread.lastOutboundAt || 0).getTime()
      return Number.isFinite(ts) && ts >= startOfDay
    }).length
    const repliesToday = threads.filter((thread) => {
      const ts = new Date(thread.lastInboundAt || 0).getTime()
      return Number.isFinite(ts) && ts >= startOfDay
    }).length
    const positiveRepliesToday = threads.filter((thread) => {
      const decision = decisions.get(thread.id)
      const ts = new Date(thread.lastInboundAt || 0).getTime()
      return Number.isFinite(ts) && ts >= startOfDay && (decision?.seller_intent === 'seller_interested' || decision?.seller_intent === 'price_interest')
    }).length
    const optOutsToday = threads.filter((thread) => {
      const decision = decisions.get(thread.id)
      const ts = new Date(thread.lastInboundAt || thread.lastMessageAt || 0).getTime()
      return Number.isFinite(ts) && ts >= startOfDay && decision?.suppression_status === 'suppressed'
    }).length
    const outboundThreadsToday = threads.filter((thread) => {
      const ts = new Date(thread.lastOutboundAt || 0).getTime()
      return Number.isFinite(ts) && ts >= startOfDay
    }).length
    const deliveredThreadsToday = threads.filter((thread) => {
      const ts = new Date(thread.lastOutboundAt || 0).getTime()
      return Number.isFinite(ts) && ts >= startOfDay && String(thread.deliveryStatus || '').toLowerCase() === 'delivered'
    }).length

    // Category tab counts must be global backend counts (pagination-safe).
    // Do NOT fall back to visible-row counts when the server returns 0 —
    // that causes phantom count inflation when counts genuinely drop to zero.
    const sv = (key: string, aliases: string[] = [], fallback?: number): number | undefined => {
      const direct = readStoreCount(key)
      if (direct !== undefined) return direct
      for (const alias of aliases) {
        const aliasValue = readStoreCount(alias)
        if (aliasValue !== undefined) return aliasValue
      }
      if (storeHasAnyCounts) return undefined
      if (threads.length > 0 && fallback !== undefined) return fallback
      return undefined
    }

    const num = (value: number | undefined): number | null => (
      typeof value === 'number' && Number.isFinite(value) ? value : null
    )

    const allCount = num(sv('all', ['all_messages'], data.allInboxCount ?? local.all))
    const newReplies = num(sv('new_replies', ['new_inbound', 'needs_reply'], local.new_replies))
    const priorityCount = num(sv('priority', ['hot_leads'], local.priority ?? local.hot_leads))
    const needsReview = num(sv('needs_review', ['manual_review'], local.needs_review))
    const followUpCount = num(sv('follow_up', ['follow_up_due', 'outbound_active'], local.follow_up ?? local.follow_up_due))
    const suppressed = num(sv('suppressed', ['dnc_opt_out'], local.suppressed))
    const coldNoResp = num(sv('cold', ['cold_no_response'], local.cold ?? local.cold_no_response))
    const deadCount = num(sv('dead', [], local.dead ?? local.wrong_number))
    const automated = num(sv('automated', ['auto_replied'], local.automated))
    const hotLeads = num(sv('hot_leads', [], local.hot_leads))
    const activeCount = num(sv('active', [], local.active))
    const waitingCount = num(sv('waiting', ['waiting_on_seller'], local.waiting ?? local.waiting_on_seller))

    return {
      ...local,
      all_messages: allCount,
      new_replies: newReplies,
      priority: priorityCount,
      negotiating: local.negotiating,
      // canonical bucket keys (sidebar uses these)
      follow_up: followUpCount,
      cold: coldNoResp,
      dead: deadCount,
      suppressed,
      // legacy aliases kept for backwards compat
      follow_up_due: followUpCount,
      waiting_on_seller: waitingCount,
      automated,
      hot_leads: hotLeads,
      needs_review: needsReview,
      cold_no_response: coldNoResp,
      wrong_number: deadCount,
      failed: local.failed,
      all: allCount,
      active: activeCount,
      waiting: waitingCount,
      my_priority: priorityCount,
      new_inbounds: newReplies,
      offer_needed: followUpCount,
      review_required: needsReview,
      active_conversations: activeCount,
      waiting_for_reply: waitingCount,
      all_threads: allCount,
      // Authoritative server total (exact head-count) with the locally-derived value only
      // as a fallback. Never page-length arithmetic.
      /*
       * §2 — Scheduled and Snoozed were absent from this object entirely, so
       * their chips read "—" (formatCount's "not measured") against counts the
       * API had been returning all along. "—" beside a real figure is worse
       * than the figure: it tells the operator the system does not know, when
       * it does. Both are now mapped like every other bucket.
       */
      scheduled: num(sv('scheduled', [], local.scheduled)),
      snoozed: num(sv('snoozed', [], local.snoozed)),
      archived: readStoreCount('archived') ?? local.archived,
      archived_leads: readStoreCount('archived') ?? local.archived,
      wrong_numbers: local.wrong_number,
      sent_today: sentToday,
      replies_today: repliesToday,
      positive_reply_rate: safeRate(positiveRepliesToday, repliesToday),
      opt_out_rate: safeRate(optOutsToday, outboundThreadsToday),
      delivery_rate: safeRate(deliveredThreadsToday, outboundThreadsToday),
      queue_health: local.automated > 0 ? 'Healthy' : 'Watch',
    }
  }, [data.allInboxCount, data.counts, decisions, threads])

  const serverAdvancedPayload = useMemo(
    () => serializeInboxFiltersForServer(advancedFilters, { stage: stageFilter, view: viewFilter }),
    [advancedFilters, stageFilter, viewFilter],
  )

  const serverFilterOptions: ApplyInboxFiltersOptions = useMemo(() => ({
    // Rows are already bucket-scoped by useInboxData / inbox/live — do not re-bucket client-side.
    skipViewFilter: true,
    skipStageFilter: false,
    skipAdvancedFilter: hasActiveAdvancedFilters(advancedFilters),
  }), [advancedFilters])

  const resolveThreadsForView = useCallback((view: InboxViewSelectValue) => {
    return applyInboxFilters(threads, {
      search: searchQuery,
      stage: stageFilter,
      view,
      advanced: advancedFilters,
    }, serverFilterOptions)
  }, [advancedFilters, searchQuery, serverFilterOptions, stageFilter, threads])

  const listStatCounts = useMemo(() => [
    { label: 'New Replies', value: viewCounts.new_replies ?? 0 },
    { label: 'Priority', value: viewCounts.priority ?? 0 },
    { label: 'Needs Review', value: viewCounts.needs_review ?? 0 },
    { label: 'Follow-Up Due', value: viewCounts.follow_up ?? 0 },
    { label: 'Auto-Eligible', value: viewCounts.automated ?? 0 },
  ], [viewCounts])

  const filtered = useMemo(() => resolveThreadsForView(viewFilter), [resolveThreadsForView, viewFilter])

  const handleLoadMore = useCallback(async () => {
    await loadMore()
    setVisibleThreadCount(prev => prev + 200)
  }, [loadMore])

  const currentInboxQuery = useMemo(() => ({
    view: viewFilter,
    stage: stageFilter,
    query: searchQuery,
    advanced: serverAdvancedPayload,
  }), [searchQuery, serverAdvancedPayload, stageFilter, viewFilter])

  /**
   * THE SEARCH BOX HAS TO ASK THE SERVER.
   *
   * Every piece of the corpus search path was already wired -- `filters.query`
   * flows through refreshInbox to fetchLiveInbox as `q`, and
   * /api/cockpit/inbox/live answers it correctly (verified 2026-09-15:
   * `q=Salazar` returns 3 matching threads, `q=Madrigal` 3 more). The one
   * missing link was the trigger: typing called setSearchQuery and nothing
   * else, so the only thing that narrowed was InboxSidebar's client-side
   * matchesSearch over the rows already in memory.
   *
   * The result was a search that could only find what was already on screen:
   * `q=Salazar` showed 0 of the 3 real matches because none were in the loaded
   * page. Any other action that happened to refresh (a view switch, applying a
   * filter) DID carry the query along, which is why it looked like it worked
   * some of the time.
   *
   * Debounced so a five-character name is one request, not five. Keyed on the
   * debounced value alone: the view / stage / advanced-filter handlers already
   * refresh with the current query, and re-firing here would double every one
   * of those round trips.
   */
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState(searchQuery)
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearchQuery(searchQuery), 300)
    return () => window.clearTimeout(timer)
  }, [searchQuery])

  const searchRefreshSignatureRef = useRef<string | null>(null)
  useEffect(() => {
    const signature = debouncedSearchQuery.trim()
    // Skip the first run: the initial list load is already in flight, and an
    // empty query here would re-request the same page.
    if (searchRefreshSignatureRef.current === null) {
      searchRefreshSignatureRef.current = signature
      return
    }
    if (searchRefreshSignatureRef.current === signature) return
    searchRefreshSignatureRef.current = signature
    setSidebarListScrollOffset(0)
    void refreshInbox({
      filters: {
        view: viewFilter,
        stage: stageFilter,
        query: debouncedSearchQuery,
        advanced: serverAdvancedPayload,
      },
      cursor: null,
      limit: 30,
      _force: true,
      // Clearing the box is a return to the active category, not a new search.
      _refreshReason: signature ? 'inbox_search_query' : 'inbox_search_cleared',
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedSearchQuery])

  const activeAdvancedFilterCount = useMemo(
    () => countActiveAdvancedFilters(advancedFilters),
    [advancedFilters],
  )

  const activeAdvancedFilterChips = useMemo(
    () => buildInboxFilterChips(advancedFilters, { stage: stageFilter, view: viewFilter }).map((chip) => ({
      key: chip.key,
      label: chip.label,
    })),
    [advancedFilters, stageFilter, viewFilter],
  )

  /** Canonical selection key → live row, so reconciliation never depends on object identity. */
  const threadBySelectionKey = useMemo(() => {
    const map = new Map<string, InboxWorkflowThread>()
    for (const thread of threads) {
      const key = resolveDealDeskSelectionKey(thread)
      if (key && !map.has(key)) map.set(key, thread)
    }
    return map
  }, [threads])

  /**
   * The selected thread object, derived from the single canonical selection.
   *
   * Resolution order matters for DD-017: the freshest row from the current list first,
   * then the last-known object for that selection key. The second branch is what keeps
   * the center and right panels rendering the previous conversation while a bucket list
   * request is in flight, instead of blanking to the global empty state.
   */
  const selected = useMemo(() => {
    if (!canonicalSelectionKey) return null
    const live = threadBySelectionKey.get(canonicalSelectionKey)
    if (live) return live
    if (selectedId) {
      const byId = threadById.get(selectedId)
      if (byId) return byId
    }
    return resolveRememberedThread(canonicalSelectionKey)
  }, [canonicalSelectionKey, resolveRememberedThread, selectedId, threadById, threadBySelectionKey])

  // Stable string key — the message effect depends on this so it only fires when the
  // thread changes, not on every inbox refresh that produces a new object reference.
  // The former `selectedThreadKeySnapshot` / `selectedIdSnapshot` locals are gone: they
  // existed to keep two selection representations usable in dep arrays (DD-018).
  const selectedKeyForEffect = canonicalSelectionKey

  /**
   * Keep the ref in sync so async callbacks read the latest thread without it being an
   * effect dependency. `useLayoutEffect` (not a render-phase assignment, §I.1) so this is
   * safe under StrictMode and concurrent rendering, and still commits before the passive
   * hydration effect below reads it.
   */
  useLayoutEffect(() => {
    selectedRef.current = selected
    deskModeRef.current = isDeskInbox
    draftThreadKeyRef.current = canonicalSelectionKey
    // Values the hydration effect reads but cannot list as dependencies without
    // re-running on every list reconcile. Refreshed every render, before the passive
    // hydration effect runs, so the effect never reads a stale capture of them.
    showGlobalEmptyWorkspaceRef.current = dealDeskSelection.showGlobalEmptyWorkspace
    effectiveActiveContextRef.current = effectiveActiveContext
  })

  /**
   * Restore the draft for the newly selected thread. Depends on the canonical selection
   * key alone, so it fires on an intentional selection change and never on a poll,
   * realtime patch, list refresh or panel refresh.
   */
  useEffect(() => {
    setDraftTextState(draftStoreRef.current.read(canonicalSelectionKey))
  }, [canonicalSelectionKey])

  // Runtime proof counters (dev / harness only — silent, no console output).
  useEffect(() => {
    markDealDeskMount('workspace')
  }, [])
  useEffect(() => {
    markDealDeskSelection({
      selectionKey: canonicalSelectionKey,
      selectionVersion,
      bucketTransitionPending: dealDeskSelection.bucketTransitionPending,
      globalEmptyWorkspace: dealDeskSelection.showGlobalEmptyWorkspace,
      lastReconcileReason: dealDeskSelection.state.lastReconcileReason,
    })
    markDealDeskGuardStats(selectionGuard.stats())
  }, [
    canonicalSelectionKey,
    dealDeskSelection.bucketTransitionPending,
    dealDeskSelection.showGlobalEmptyWorkspace,
    dealDeskSelection.state.lastReconcileReason,
    selectionGuard,
    selectionVersion,
  ])

  const canonicalSelectedContext = useMemo(
    () => resolveCanonicalWorkspaceContext({
      selected,
      dealContext,
      activeContext: effectiveActiveContext,
    }),
    [selected, dealContext, effectiveActiveContext],
  )

  const workspaceThread = useMemo(
    () => selected ?? threadStubFromActiveContext(effectiveActiveContext, canonicalSelectedContext),
    [selected, effectiveActiveContext, canonicalSelectedContext],
  )

  const mapSelectedPropertyId = useMemo(
    () => resolveSubjectPropertyId(
      workspaceThread,
      canonicalSelectedContext as unknown as Record<string, unknown> | null,
    ),
    [canonicalSelectedContext, workspaceThread],
  )
  const [mapPropertyCoords, setMapPropertyCoords] = useState<{ propertyId: string; lat: number; lng: number } | null>(null)
  const mapPropertyCoordsRef = useRef(mapPropertyCoords)
  mapPropertyCoordsRef.current = mapPropertyCoords

  useEffect(() => {
    let cancelled = false
    /*
     * IDEMPOTENT. The deps here are rebuilt on most renders, and this effect
     * used to clear the coordinates unconditionally on every run — one
     * setState per render, which React reported as "Maximum update depth
     * exceeded" whenever the page re-rendered quickly (the map's composer
     * recording a voice message). Clear only on a subject change; never
     * refetch coordinates already resolved for this property.
     */
    const current = mapPropertyCoordsRef.current
    if (current && current.propertyId === mapSelectedPropertyId) return () => { cancelled = true }
    if (current) setMapPropertyCoords(null)
    if (!workspaceThread || !mapSelectedPropertyId) return () => { cancelled = true }

    const hydrated = mapThreads.find((thread) => (
      thread.id === workspaceThread.id
      || thread.threadKey === workspaceThread.threadKey
      || getConversationThreadIdForThread(thread) === getConversationThreadIdForThread(workspaceThread)
    )) ?? workspaceThread
    const withContext = applySubjectCoordinates(
      hydrated,
      canonicalSelectedContext as unknown as Record<string, unknown> | null,
    )
    if (!threadNeedsCoordinates(withContext)) return () => { cancelled = true }

    void fetchPropertyRecord(mapSelectedPropertyId).then((record) => {
      if (cancelled || !record) return
      const resolved = applySubjectCoordinates(
        hydrated,
        canonicalSelectedContext as unknown as Record<string, unknown> | null,
        record,
      )
      if (!resolved || threadNeedsCoordinates(resolved)) return
      const lat = Number((resolved as { lat?: number }).lat ?? (resolved as { latitude?: number }).latitude)
      const lng = Number((resolved as { lng?: number }).lng ?? (resolved as { longitude?: number }).longitude)
      setMapPropertyCoords({ propertyId: mapSelectedPropertyId, lat, lng })
    }).catch(() => {})

    return () => { cancelled = true }
  }, [
    canonicalSelectedContext,
    mapSelectedPropertyId,
    mapThreads,
    workspaceThread,
  ])

  const mapSelectedThread = useMemo(() => {
    if (!workspaceThread) return null
    const hydrated = mapThreads.find((thread) => (
      thread.id === workspaceThread.id
      || thread.threadKey === workspaceThread.threadKey
      || getConversationThreadIdForThread(thread) === getConversationThreadIdForThread(workspaceThread)
    )) ?? workspaceThread
    const withContext = applySubjectCoordinates(
      hydrated,
      canonicalSelectedContext as unknown as Record<string, unknown> | null,
    ) ?? hydrated
    if (
      mapPropertyCoords
      && mapPropertyCoords.propertyId === mapSelectedPropertyId
      && threadNeedsCoordinates(withContext)
    ) {
      return mergeThreadCoordinates(withContext, mapPropertyCoords.lat, mapPropertyCoords.lng)
    }
    return withContext
  }, [canonicalSelectedContext, mapPropertyCoords, mapSelectedPropertyId, mapThreads, workspaceThread])

  const inboxHighlightId = useMemo(
    () => resolveInboxHighlightId(threads, selected, effectiveActiveContext),
    [threads, selected, effectiveActiveContext],
  )

  // Keep the last-known object for the selected conversation renderable. This is what
  // lets the workspace survive a bucket switch without blanking (DD-017).
  useEffect(() => {
    if (selected) rememberThread(selected)
  }, [rememberThread, selected])
  const buyerDataEnabled = selectedWorkspaceViews.includes('buyer_match') || selectedWorkspaceViews.includes('command_map')
  const buyerCommandData = useBuyerCommandData(workspaceThread, buyerFilters, { enabled: buyerDataEnabled })

  useEffect(() => {
    if (selectedBuyerKey && buyerCommandData.matches.some((match) => match.buyerKey === selectedBuyerKey)) return
    if (selectedBuyerKey && buyerCommandData.profilePoints.some((profile) => profile.buyerKey === selectedBuyerKey)) return
    if (selectedBuyerKey && buyerCommandData.recentPurchases.some((purchase) => purchase.buyerKey === selectedBuyerKey)) return
    setSelectedBuyerKey(
      buyerCommandData.matches[0]?.buyerKey
      || buyerCommandData.profilePoints[0]?.buyerKey
      || buyerCommandData.recentPurchases[0]?.buyerKey
      || null,
    )
  }, [buyerCommandData.matches, buyerCommandData.profilePoints, buyerCommandData.recentPurchases, selectedBuyerKey])

  const _selectedFilteredOut = useMemo(() => (
    Boolean(selected && !filtered.some((thread) => thread.id === selected.id))
  ), [filtered, selected])
  void _selectedFilteredOut
  const _showSelectedInFilter = useCallback(() => {
    if (!selected) return
    const decision = decisions.get(selected.id)
    let nextView: InboxViewSelectValue = 'all_conversations'
    setSearchQuery('')
    setAdvancedFilters({ outOfStateOwner: 'all' })
    setStageFilter('all_stages')
    if (decision?.inbox_bucket === 'new_replies') nextView = 'new_replies'
    else if (decision?.inbox_bucket === 'priority') nextView = 'priority'
    else if (decision?.inbox_bucket === 'needs_review') nextView = 'needs_review'
    else if (decision?.inbox_bucket === 'follow_up' || decision?.inbox_bucket === 'follow_up_due') nextView = 'follow_up'
    else if (decision?.inbox_bucket === 'cold' || decision?.inbox_bucket === 'cold_no_response') nextView = 'cold'
    else if (decision?.inbox_bucket === 'dead') nextView = 'dead'
    else if (decision?.inbox_bucket === 'suppressed' || decision?.inbox_bucket === 'dnc_suppressed') nextView = 'suppressed'
    else if (decision?.inbox_bucket === 'negotiating') nextView = 'negotiating'
    else if (decision?.inbox_bucket === 'waiting_on_seller') nextView = 'waiting_on_seller'
    else if (decision?.inbox_bucket === 'automated') nextView = 'automated'
    setViewFilter(nextView)
    void refreshInbox({
      filters: {
        view: nextView,
        stage: 'all_stages',
        query: '',
        advanced: { outOfStateOwner: 'all' },
      },
      cursor: null,
      limit: 100,
    })
  }, [decisions, refreshInbox, selected])
  void _showSelectedInFilter

  // NOTE: the old `selected → setSelectedId/setSelectedThreadKey` self-sync effect is
  // gone. It existed only to keep two writable representations agreeing with each other;
  // with one canonical source there is nothing to sync (DD-018).

  // S0: the context a Close dismissed — the re-anchor below must not re-open it.
  // State, not a ref: the selection callbacks below are passed to children during render.
  const [dismissedContext, setDismissedContext] = useState<string | null>(null)
  // A dismissal only holds while the context still names the dismissed entity (derived, pure).
  const activeDismissal = nextDismissal(effectiveActiveContext, dismissedContext)
  useEffect(() => {
    if (!shouldReanchorFromContext(effectiveActiveContext, {
      selectedMatches: Boolean(selected && activeContextMatchesThread(effectiveActiveContext, selected)),
      dismissed: activeDismissal,
    })) return

    const match = findThreadForActiveContext(threads, effectiveActiveContext)
    // No match: routing context stays pointed at the entity, but we do NOT invent a
    // selection out of a bare threadKey — that was one of the eight representations.
    if (!match) return
    selectFromExternalContext(match)
  }, [activeDismissal, effectiveActiveContext, selectFromExternalContext, selected, threads])

  /**
   * Reconcile the canonical selection against every resolved list.
   *
   * This is the single place a list result may influence the selection, and it delegates
   * the whole policy to the reducer: preserve the selection when the thread is still
   * present, auto-select the first eligible row exactly once per bucket transition, and
   * only confirm an empty state after the result actually lands (DD-017).
   *
   * The previous implementation auto-selected from a 400 ms `setTimeout` on every change
   * of `filtered`, which is why a poll or a filter keystroke could re-select.
   */
  useEffect(() => {
    if (isMobileInboxShell) return
    if (typeof window !== 'undefined' && (window as Window & { __INBOX_PROOF_DISABLE_AUTO_SELECT__?: boolean }).__INBOX_PROOF_DISABLE_AUTO_SELECT__) {
      return
    }
    if (_dataLoading) return
    /**
     * Reconcile only when the result can actually change the selection.
     *
     * `filtered` is recomputed on every 15s poll and every realtime patch, and
     * `reconcileList` resolves a canonical thread reference per row — an O(n) identity
     * pass over up to `visibleThreadCount` (1000) rows. Running it on every poll was a
     * measurable regression for no benefit: with no transition pending and the selected
     * key present, the reducer's only possible outcome is `preserved_selection`.
     *
     * The two cases that need it: a pending bucket transition, and a selection that is
     * absent from the current list (successor policy / auto-select).
     */
    const needsReconcile =
      bucketTransitionPending ||
      canonicalSelectionKey === null ||
      !filtered.some((thread) => resolveDealDeskSelectionKey(thread) === canonicalSelectionKey)
    if (!needsReconcile) return
    reconcileList(String(viewFilter), filtered)
  }, [
    _dataLoading,
    bucketTransitionPending,
    canonicalSelectionKey,
    filtered,
    isMobileInboxShell,
    reconcileList,
    viewFilter,
  ])

  const selectedSuppressed = useMemo(() => (selected ? isSuppressedThread(selected) : false), [selected])

  const adaptiveSuggestions = useMemo(() => {
    if (!selected) return []
    return buildAdaptiveSuggestions(selected, selectedSuppressed) as any[]
  }, [selected, selectedSuppressed])

  const selectedPendingMessages = useMemo(() => {
    if (!selected) return []
    return pendingMessagesByThread[selected.id] ?? []
  }, [pendingMessagesByThread, selected])

  const displayedMessages = useMemo(() => {
    const events = selectedMessages.filter(m => m.direction === 'outbound')
    const pending = selectedPendingMessages

    const filteredPending = pending.filter(p => {
      const match = events.some(e => {
        const pMeta = p.developerMeta || {}
        const eMeta = e.metadata || {}
        
        // 1. metadata.client_send_id
        if (pMeta.client_send_id && pMeta.client_send_id === eMeta.client_send_id) return true
        
        // 2. queue_id match (via event metadata)
        if (pMeta.queue_id && pMeta.queue_id === eMeta.queue_id) return true

        // 3. Provider ID match
        if (p.id && p.id === e.id) return true
        
        // 4. Temporal/Body match (within 180 seconds)
        const pTs = new Date(p.createdAt).getTime()
        const eTs = new Date(e.createdAt).getTime()
        if (Math.abs(pTs - eTs) < 180000 && p.body.trim() === e.body.trim()) return true
        
        return false
      })

      if (match) {
        console.debug('[InboxLifecycle] queue row hidden because matching event exists', { body: p.body })
        return false
      }
      
      console.debug('[InboxLifecycle] queue row rendered as pending because no event exists', { body: p.body })
      return true
    })

    // 6. Dedupe failed rows (same from/to/body within 5 min)
    const uniquePending: ThreadMessage[] = []
    const pendingSeen = new Set<string>()
    filteredPending.forEach(p => {
      const key = `${p.fromNumber}:${p.toNumber}:${p.body.trim()}:${Math.floor(new Date(p.createdAt).getTime() / 300000)}`
      if (!pendingSeen.has(key)) {
        pendingSeen.add(key)
        uniquePending.push(p)
      } else {
        console.debug('[InboxLifecycle] failed queue deduped', { body: p.body })
      }
    })

    return dedupeMessages([...selectedMessages, ...uniquePending])
  }, [selectedMessages, selectedPendingMessages])

  /*
   * DESK: the automation's own queued reply is shown as a scheduled bubble the
   * moment it exists (send_queue, read-only) — never hidden behind a typing
   * animation and never invisible until sent. Fed by the selected-thread
   * channel's send_queue events and, when the seller's latest message names a
   * queue row the room has not seen, by one read of that row.
   */
  const [deskQueue, setDeskQueue] = useState<{ key: string | null; items: ThreadMessage[]; statuses: Record<string, string> }>({ key: null, items: [], statuses: {} })
  const upsertDeskQueueRow = useCallback((selectionKey: string, row: Record<string, unknown>) => {
    const queueId = String(row.id ?? '').trim()
    if (!queueId) return
    const bubble = queueRowToBubble(row)
    const status = String(row.queue_status ?? '').trim().toLowerCase()
    setDeskQueue((current) => {
      const sameThread = current.key === selectionKey
      const items = (sameThread ? current.items : []).filter((item) => item.developerMeta?.queue_id !== queueId)
      const statuses = { ...(sameThread ? current.statuses : {}), ...(status ? { [queueId]: status } : {}) }
      return { key: selectionKey, items: bubble ? [...items, bubble] : items, statuses }
    })
  }, [])

  const commandIntel = useMemo(
    () => buildThreadCommandIntel(selected, displayedMessages, threadContext, threadIntelligence),
    [displayedMessages, selected, threadContext, threadIntelligence],
  )

  const liveCommandFeed = useMemo<ThreadCommandIntel[]>(() => {
    return threads
      .slice(0, 8)
      .map((thread) => {
        // Identity comparison goes through the canonical key, so a row whose `threadKey`
        // happens to differ in shape from the selection still matches its own thread.
        const isSelected =
          canonicalSelectionKey !== null && resolveDealDeskSelectionKey(thread) === canonicalSelectionKey
        return buildThreadCommandIntel(
          thread,
          isSelected ? displayedMessages : [],
          isSelected ? threadContext : null,
          isSelected ? threadIntelligence : null,
        )
      })
      .filter((item): item is ThreadCommandIntel => Boolean(item))
  }, [canonicalSelectionKey, displayedMessages, threadContext, threadIntelligence, threads])

  const activeWorkspaceView = selectedWorkspaceViews[0] ?? DEFAULT_WORKSPACE_VIEWS[0]
  const selectedWorkspacePreset = useMemo(
    () => NEXUS_WORKSPACE_PRESETS.find((workspace) => workspace.key === selectedWorkspaceKey) ?? NEXUS_WORKSPACE_PRESETS[0],
    [selectedWorkspaceKey],
  )
  const workspaceFlexBases = useMemo(
    () => computeWorkspaceFlexBases(selectedWorkspaceViews, workspaceWidthOverrides),
    [selectedWorkspaceViews, workspaceWidthOverrides],
  )
  const workspaceWidths = useMemo(
    () => computeWorkspaceWidths(selectedWorkspaceViews, workspaceWidthOverrides),
    [selectedWorkspaceViews, workspaceWidthOverrides],
  )
  const activeWorkspaceLabel = selectedWorkspacePreset.label
  const activeContextSubtitle = selectedWorkspacePreset.description

  const handleNavigateInboxView = useCallback((view: string) => {
    const viewMap: Record<string, InboxViewSelectValue> = {
      needs_review: 'needs_review',
      follow_up: 'follow_up_due',
      failed: 'failed',
    }
    const nextView = viewMap[view] ?? (view as InboxViewSelectValue)
    setViewFilter(nextView)
    setSidebarListScrollOffset(0)
    // DD-017: mark the *list* as transitioning. The selection and its hydrated panels are
    // deliberately left intact until the new list resolves and the reducer reconciles.
    requestBucket(String(nextView))
    void refreshInbox({
      filters: {
        view: nextView,
        stage: stageFilter,
        query: searchQuery,
        advanced: serverAdvancedPayload,
      },
      cursor: null,
      limit: 30,
      _force: true,
      _timeoutMode: 'manual_bucket_switch',
      _refreshReason: 'navigate_inbox_view',
    })
    if (!selectedWorkspaceViews.includes('thread')) {
      setSelectedWorkspaceViews((current) => (['thread', ...current] as InboxWorkspaceView[]).slice(0, MAX_TOGGLED_VIEWS))
    }
    pushRoutePath('/inbox')
  }, [refreshInbox, requestBucket, searchQuery, selectedWorkspaceViews, serverAdvancedPayload, stageFilter])

  const viewLabelByKey = useMemo(
    () => new Map(WORKSPACE_VIEW_OPTIONS.map((view) => [view.key, view.label.replace(' View', '')])),
    [],
  )
  const activeViewChips = useMemo(
    () => selectedWorkspaceViews.map((view) => ({ key: view, label: viewLabelByKey.get(view) ?? view })),
    [selectedWorkspaceViews, viewLabelByKey],
  )
  const activeViewMenuKeys = useMemo(
    () => selectedWorkspaceViews.map((view) => view === 'metrics' ? 'analytics' : view),
    [selectedWorkspaceViews],
  )
  const topSearchContext = useMemo(() => ({
    routePath: '/inbox',
    currentView: activeWorkspaceView,
    selectedMarket: commandMapMarket || advancedFilters.market || selected?.market || null,
    activeMapTheme: commandMapTheme,
    activeFilters: {
      market: advancedFilters.market || commandMapMarket || '',
      sourceMode,
      stageFilter,
      viewFilter,
    },
  }), [activeWorkspaceView, advancedFilters.market, commandMapMarket, commandMapTheme, selected?.market, sourceMode, stageFilter, viewFilter])
  const {
    loading: topSearchLoading,
    groupedResults: topSearchGroups,
  } = useInboxTopSearch(topSearchQuery, topSearchContext)

  const autonomyModel = useMemo(
    () => buildAutonomousEngineModel({
      threads,
      threadIntel: liveCommandFeed,
      queueModel,
      templates: templateInventory,
      activities: activityFeed,
      controls: autonomyControls,
    }),
    [activityFeed, autonomyControls, liveCommandFeed, queueModel, templateInventory, threads],
  )

  // The classifier records the language of every seller message; the latest
  // one is the most direct evidence of what the seller reads.
  const inboundMessageLanguage = useMemo(() => {
    for (let i = selectedMessages.length - 1; i >= 0; i -= 1) {
      const message = selectedMessages[i]
      if (message.direction !== 'inbound') continue
      const meta = (message.metadata ?? {}) as Record<string, unknown>
      const payload = (meta.payload && typeof meta.payload === 'object' ? meta.payload : {}) as Record<string, unknown>
      const inner = (payload.metadata && typeof payload.metadata === 'object' ? payload.metadata : {}) as Record<string, unknown>
      const code = normalizeLanguageCode(meta.language ?? payload.language ?? inner.language)
      if (code) return code
    }
    return null
  }, [selectedMessages])

  const sellerLanguageCode = useMemo(() => {
    if (!selected && !threadIntelligence) return null

    const selectedRecord = (selected ?? {}) as unknown as Record<string, unknown>
    const intelligenceRecord = (threadIntelligence ?? {}) as Record<string, unknown>

    const candidates: unknown[] = [
      selectedRecord.sellerLanguage,
      selectedRecord.seller_language,
      selectedRecord.detectedLanguage,
      selectedRecord.detected_language,
      intelligenceRecord.seller_language,
      intelligenceRecord.detected_language,
      intelligenceRecord.language_code,
      intelligenceRecord.language,
      intelligenceRecord.preferred_language,
      inboundMessageLanguage,
      detectedThreadLanguage,
    ]

    for (const candidate of candidates) {
      const normalized = normalizeLanguageCode(candidate)
      if (normalized) return normalized
    }
    return null
  }, [detectedThreadLanguage, inboundMessageLanguage, selected, threadIntelligence])

  const sellerLanguageLabel = useMemo(
    () => languageLabelFor(sellerLanguageCode),
    [sellerLanguageCode],
  )

  const threadHasInboundMessages = useMemo(
    () => selectedMessages.some((message) => message.direction === 'inbound' && message.body.trim().length > 0),
    [selectedMessages],
  )

  /*
   * §5B — A PROSPECT WITH NO CONVERSATION SHOWS NO CONVERSATION.
   *
   * Selecting a linked person whose number has never been messaged used to
   * leave the PREVIOUS person's timeline onscreen under the new name -- the
   * operator reads Jose's history believing it is Maria's. Recording that the
   * active selection has no thread lets the Conversation render its truthful
   * empty state while property and prospect context stay put.
   */
  const [participantWithoutThread, setParticipantWithoutThread] = useState<
    { name: string; phone: string } | null
  >(null)

  const displayedMessagesWithTranslation = useMemo(() => {
    /*
     * §5B — the selected person has no conversation, so show none.
     *
     * `displayedMessages` still holds the PREVIOUS thread's timeline until a
     * new one is selected. Rendering it under the new person's name is how a
     * Jose conversation ended up presented as Maria's.
     */
    if (participantWithoutThread) return []
    if (threadViewMode !== 'translated') return displayedMessages
    return displayedMessages.map((message: ThreadMessage) => {
      if (message.direction !== 'inbound') return message
      const translated = threadTranslations[message.id]
      if (!translated || translated === message.body) return message
      return {
        ...message,
        body: translated,
      }
    })
  }, [displayedMessages, threadTranslations, threadViewMode, participantWithoutThread])

  const applySavedPreset = useCallback((preset: InboxSavedFilterPreset) => {
    console.log('[BUCKET_CLICK]', preset)
    if (DEV) {
      console.log(`[NexusInboxActionNoRefresh]`, {
        action: `apply_preset_${preset}`,
        optimistic: true,
        preventedDefault: true,
        stoppedPropagation: true
      })
    }
    setSavedPreset(preset)
    const config = getSavedPresetConfig(preset)
    const isPrimaryCategoryTab = (
      preset === 'all_messages'
      || preset === 'my_priority'
      || preset === 'new_inbounds'
      || preset === 'review_required'
      || preset === 'waiting'
    )
    const nextView = (config.view ?? viewFilter)
    const nextStage = isPrimaryCategoryTab ? 'all_stages' : (config.stage ?? stageFilter)
    const nextSearch = searchQuery
    const nextAdvanced = config.advanced
      ? { ...advancedFilters, ...config.advanced }
      : advancedFilters

    if (isPrimaryCategoryTab) {
      setStageFilter('all_stages')
    } else {
      if (config.stage) setStageFilter(config.stage)
      if (config.advanced) setAdvancedFilters((current) => ({ ...current, ...config.advanced }))
    }
    if (config.view) {
      console.log('[BUCKET_STATE_SET]', config.view)
      setViewFilter(config.view)
    }

    // Virtual list scroll offset is global — reset on every bucket switch so a deep
    // scroll in All Messages cannot leave Priority/New Replies looking blank.
    setSidebarListScrollOffset(0)

    // DD-017: this used to null the selection, which fired the hydration effect's null
    // branch and blanked the center and right panels before an auto-select effect picked
    // another row. The transition is now list-local: the previously hydrated workspace
    // stays on screen and the reducer reconciles once the new rows land.
    requestBucket(String(nextView))

    // Load category-specific rows from backend so paginated local state reflects the selected tab.
    void refreshInbox({
      filters: {
        view: nextView,
        stage: nextStage,
        query: nextSearch,
        advanced: serializeInboxFiltersForServer(nextAdvanced, { stage: nextStage, view: nextView }),
      },
      cursor: null,
      limit: 30,
      _force: true,
      _timeoutMode: 'manual_bucket_switch',
      _refreshReason: 'manual_bucket_switch',
    })
  }, [advancedFilters, DEV, refreshInbox, requestBucket, searchQuery, stageFilter, viewFilter])

  const applyRightSavedPreset = useCallback((preset: InboxSavedFilterPreset) => {
    if (DEV) {
      console.log(`[NexusInboxActionNoRefresh]`, {
        action: `apply_right_preset_${preset}`,
        optimistic: true,
        preventedDefault: true,
        stoppedPropagation: true
      })
    }
    setRightSavedPreset(preset)
    const config = getSavedPresetConfig(preset)
    if (config.view) setRightViewFilter(config.view)
  }, [DEV])

  const setActiveOverlay = useCallback((activeOverlay: ActiveOverlay) => {
    setLayoutState((current) => ({ ...current, activeOverlay }))
  }, [])

  const announceLayout = useCallback((message: string) => {
    lcToast({ title: message, detail: 'NEXUS layout updated', severity: 'success' })
  }, [])

  const handleResetFilters = useCallback(() => {
    const cleared = clearAllAdvancedFilters()
    setSearchQuery('')
    setStageFilter('all_stages')
    setViewFilter('all_conversations')
    setAdvancedFilters(cleared)
    setSavedPreset('all_messages')
    // Filter reset is a list transition, not a selection teardown (DD-017).
    requestBucket('all_conversations')
    void refreshInbox({
      filters: {
        view: 'all_conversations',
        stage: 'all_stages',
        query: '',
        advanced: serializeInboxFiltersForServer(cleared),
      },
      cursor: null,
      limit: 100,
      _force: true,
      _refreshReason: 'clear_all_filters',
    })
  }, [refreshInbox, requestBucket])

  const handleApplyAdvancedFilters = useCallback((payload: {
    view: InboxViewSelectValue
    stage: InboxStageSelectValue
    advanced: InboxAdvancedFilters
  }) => {
    setViewFilter(payload.view)
    setStageFilter(payload.stage)
    setAdvancedFilters(payload.advanced)
    void refreshInbox({
      filters: {
        view: payload.view,
        stage: payload.stage,
        query: searchQuery,
        advanced: serializeInboxFiltersForServer(payload.advanced, { stage: payload.stage, view: payload.view }),
      },
      cursor: null,
      limit: 100,
      _force: true,
      _refreshReason: 'advanced_filters_apply',
    })
  }, [refreshInbox, searchQuery])

  const handleRemoveAdvancedFilterChip = useCallback((chipKey: string) => {
    const chip = buildInboxFilterChips(advancedFilters, { stage: stageFilter, view: viewFilter })
      .find((entry) => entry.key === chipKey)
    if (!chip) return
    const nextAdvanced = chip.clear(advancedFilters)
    setAdvancedFilters(nextAdvanced)
    void refreshInbox({
      filters: {
        view: viewFilter,
        stage: stageFilter,
        query: searchQuery,
        advanced: serializeInboxFiltersForServer(nextAdvanced, { stage: stageFilter, view: viewFilter }),
      },
      cursor: null,
      limit: 100,
      _force: true,
      _refreshReason: 'advanced_filter_chip_remove',
    })
  }, [advancedFilters, refreshInbox, searchQuery, stageFilter, viewFilter])

  const handleRetryInboxLoad = useCallback(() => {
    void refreshInbox({
      filters: currentInboxQuery,
      cursor: null,
      limit: 100,
    })
  }, [currentInboxQuery, refreshInbox])

  const handleFocusWorkspaceView = useCallback((view: InboxWorkspaceView) => {
    setSelectedWorkspaceViews((current) => {
      if (current[0] === view) return current
      let nextViews: InboxWorkspaceView[]
      if (!current.includes(view)) {
        if (current.length >= MAX_TOGGLED_VIEWS) {
          nextViews = [view, ...current.slice(0, MAX_TOGGLED_VIEWS - 1)]
        } else {
          nextViews = [view, ...current]
        }
      } else {
        nextViews = [view, ...current.filter((item) => item !== view)]
      }
      setWorkspaceWidthOverrides((existing) => sanitizeWorkspaceWidthOverrides(nextViews, existing))
      return nextViews
    })
  }, [])

  const focusWorkspaceView = useCallback((view: InboxWorkspaceView) => {
    handleFocusWorkspaceView(view)
  }, [handleFocusWorkspaceView])

  const handleSelectWorkspace = useCallback((workspaceKey: string) => {
    if (isMobile && !isRouteFullscreen && workspaceKey !== DEFAULT_WORKSPACE_KEY) {
      return
    }
    const preset = NEXUS_WORKSPACE_PRESETS.find((workspace) => workspace.key === workspaceKey)
    if (!preset) return
    let views = [...preset.views]
    try {
      const raw = window.localStorage.getItem(WORKSPACE_VIEWS_STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<Record<NexusWorkspaceKey, InboxWorkspaceView[]>>
        const saved = parsed[workspaceKey as NexusWorkspaceKey]
        if (Array.isArray(saved) && saved.length > 0) {
          const restored = saved.filter((view) => WORKSPACE_VIEW_OPTIONS.some((opt) => opt.key === view)) as InboxWorkspaceView[]
          if (restored.length > 0) views = normalizePersistedWorkspaceViews(preset.key, restored)
        }
      }
    } catch {}
    setSelectedWorkspaceKey(preset.key)
    setSelectedWorkspaceViews(views)
    setWorkspaceWidthOverrides(resolvePresetWidthOverrides(views, preset.widths))
  }, [isMobile, isRouteFullscreen])

  const persistWorkspaceViewOverride = useCallback((workspaceKey: NexusWorkspaceKey, views: InboxWorkspaceView[]) => {
    try {
      const raw = window.localStorage.getItem(WORKSPACE_VIEWS_STORAGE_KEY)
      const existing = raw ? JSON.parse(raw) as Partial<Record<NexusWorkspaceKey, InboxWorkspaceView[]>> : {}
      existing[workspaceKey] = views
      window.localStorage.setItem(WORKSPACE_VIEWS_STORAGE_KEY, JSON.stringify(existing))
    } catch {}
  }, [])

  const clearWorkspaceViewOverride = useCallback((workspaceKey: NexusWorkspaceKey) => {
    try {
      const raw = window.localStorage.getItem(WORKSPACE_VIEWS_STORAGE_KEY)
      if (!raw) return
      const existing = JSON.parse(raw) as Partial<Record<NexusWorkspaceKey, InboxWorkspaceView[]>>
      delete existing[workspaceKey]
      window.localStorage.setItem(WORKSPACE_VIEWS_STORAGE_KEY, JSON.stringify(existing))
    } catch {}
  }, [])

  const handleSelectWorkspaceView = useCallback((viewKey: string) => {
    const viewMenuOption = WORKSPACE_VIEW_MENU_OPTIONS.find((option) => option.key === viewKey)
    if (viewMenuOption?.status) {
      lcToast({
        title: viewMenuOption.status === 'backend_not_ready' ? 'Backend Not Ready' : 'Coming Soon',
        detail: `${viewMenuOption.label} is visible but not fully implemented yet.`,
        severity: 'warning',
      })
      return
    }
    if (viewKey === 'analytics') {
      const mappedView: InboxWorkspaceView = 'metrics'
      setSelectedWorkspaceViews((current) => {
        if (current.includes(mappedView)) {
          if (current.length <= 1) {
            lcToast({
              title: 'View Required',
              detail: 'At least one view must stay active.',
              severity: 'warning',
            })
            return current
          }
          const nextViews = current.filter((view) => view !== mappedView)
          setWorkspaceWidthOverrides((existing) => sanitizeWorkspaceWidthOverrides(nextViews, existing))
          return nextViews
        }
        const nextViews = [mappedView, ...current.filter((view) => view !== mappedView)].slice(0, MAX_TOGGLED_VIEWS)
        setWorkspaceWidthOverrides((existing) => sanitizeWorkspaceWidthOverrides(nextViews, existing))
        return nextViews
      })
      return
    }
    const asWorkspaceView = viewKey as InboxWorkspaceView
    if (!WORKSPACE_VIEW_OPTIONS.some((option) => option.key === asWorkspaceView)) return
    if (asWorkspaceView === 'deal_intelligence' && isMobile && !isRouteFullscreen) {
      openInboxDealIntelligence()
      return
    }
    setSelectedWorkspaceViews((current) => {
      if (current.includes(asWorkspaceView)) {
        if (current.length <= 1) {
          lcToast({
            title: 'View Required',
            detail: 'At least one view must stay active.',
            severity: 'warning',
          })
          return current
        }
        const nextViews = current.filter((view) => view !== asWorkspaceView)
        setWorkspaceWidthOverrides((existing) => sanitizeWorkspaceWidthOverrides(nextViews, existing))
        return nextViews
      }
      const nextViews = [asWorkspaceView, ...current.filter((view) => view !== asWorkspaceView)].slice(0, MAX_TOGGLED_VIEWS)
      setWorkspaceWidthOverrides((existing) => sanitizeWorkspaceWidthOverrides(nextViews, existing))
      return nextViews
    })
  }, [lcToast, isMobile, isRouteFullscreen])

  const handleSelectWorkspaceViewWidth = useCallback((viewKey: string, width: ViewWidthPercent) => {
    const normalizedViewKey = viewKey === 'analytics'
        ? 'metrics'
        : viewKey

    const view = normalizedViewKey as InboxWorkspaceView
    if (!WORKSPACE_VIEW_OPTIONS.some((option) => option.key === view)) return

    if (width === '100') {
      setSelectedWorkspaceViews([view])
      setWorkspaceWidthOverrides({})
      return
    }

    setSelectedWorkspaceViews((current) => {
      let nextViews = current.includes(view)
        ? [view, ...current.filter((item) => item !== view)]
        : [view, ...current.slice(0, MAX_TOGGLED_VIEWS - 1)]

      if (nextViews.length === 1) {
        const fallback = view === 'deal_intelligence' ? 'thread' : 'deal_intelligence'
        nextViews = [view, fallback]
      }

      setWorkspaceWidthOverrides(() =>
        sanitizeWorkspaceWidthOverrides(nextViews, { [view]: width }),
      )
      return nextViews
    })
  }, [persistWorkspaceViewOverride, selectedWorkspaceKey])

  const handleToggleActiveViewChip = useCallback((viewKey: string) => {
    setSelectedWorkspaceViews((current) => {
      if (!current.includes(viewKey as InboxWorkspaceView)) return current
      if (current.length <= 1) {
        lcToast({
          title: 'View Required',
          detail: 'At least one view must stay active.',
          severity: 'warning',
        })
        return current
      }
      const nextViews = current.filter((view) => view !== viewKey)
      setWorkspaceWidthOverrides((existing) => sanitizeWorkspaceWidthOverrides(nextViews, existing))
      return nextViews
    })
  }, [])

  const openGlobalCommand = useCallback((initialQuery = '') => {
    window.dispatchEvent(new CustomEvent(GLOBAL_COMMAND_OPEN_EVENT, { detail: { initialQuery } }))
  }, [])

  const handleExecuteTopSearchResult = useCallback((result: CommandResult) => {
    if (result.route && result.route !== window.location.pathname) {
      pushRoutePath(result.route)
    }

    if (result.location) {
      saveRecentCommandLocation(result.location)
    }

    const eventName = result.action?.eventName || GLOBAL_COMMAND_ACTION_EVENT
    if (result.payload || result.action?.eventName) {
      window.dispatchEvent(new CustomEvent(eventName, {
        detail: {
          ...result.payload,
          route: result.route,
          resultId: result.id,
          resultType: result.type,
        },
      }))
    }

    setTopSearchQuery('')
  }, [])

  useEffect(() => {
    window.dispatchEvent(new CustomEvent(GLOBAL_COMMAND_CONTEXT_EVENT, {
      detail: {
        routePath: '/inbox',
        currentView: activeWorkspaceView,
        selectedMarket: commandMapMarket || advancedFilters.market || selected?.market || null,
        activeMapTheme: commandMapTheme,
        activeFilters: {
          searchQuery,
          stageFilter,
          viewFilter,
          sourceMode,
          market: advancedFilters.market || commandMapMarket || '',
        },
      },
    }))
  }, [activeWorkspaceView, advancedFilters.market, commandMapMarket, commandMapTheme, searchQuery, selected?.market, sourceMode, stageFilter, viewFilter])

  const setActiveContext = useCallback((nextContext: ActiveInboxContext, options?: SetActiveContextOptions) => {
    // GLOBAL PROPERTY LOCATOR, published from the ONE choke point every view
    // funnels a selection through.
    //
    // Publishing it only from InboxPage.handleSelect was too narrow: selecting a
    // row in Map, Pipeline, Queue, Lists, Calendar or the activity feed also
    // sets the active context, and the operator expects any of those to carry to
    // the dock exactly like an inbox selection. setPropertyLocator ignores a
    // payload with no identifiers, so the partial contexts these views emit
    // while clearing state cannot wipe a good locator.
    setPropertyLocator({
      propertyId: nextContext.propertyId ?? null,
      threadKey: nextContext.threadKey ?? null,
      masterOwnerId: nextContext.masterOwnerId ?? nextContext.sellerId ?? null,
      prospectId: nextContext.prospectId ?? null,
      opportunityId: nextContext.opportunityId ?? null,
      address: nextContext.propertyAddress ?? null,
    })
    setActiveContextState((current) => {
      const merged = { ...current, ...nextContext }
      if (nextContext.sourceView === 'inbox' && nextContext.opportunityId === undefined) {
        delete merged.opportunityId
      }
      const match = findThreadForActiveContext(threads, merged)
      // Routing context anchors a selection only when it resolves to a real thread. A
      // bare `threadKey` no longer becomes a selection of its own (DD-018).
      if (match) selectFromExternalContext(match)
      return merged
    })
    setPreviewContext(null)
    setUniversalEntityContext((current) => {
      const merged = mergeUniversalContexts(current, {
        entityType: nextContext.entityType ?? (nextContext.propertyId ? 'property' : nextContext.prospectId ? 'prospect' : nextContext.masterOwnerId || nextContext.sellerId ? 'master_owner' : current.entityType),
        entityId: nextContext.entityId ?? nextContext.propertyId ?? nextContext.prospectId ?? nextContext.masterOwnerId ?? nextContext.sellerId ?? current.entityId,
        propertyId: nextContext.propertyId ?? current.propertyId,
        masterOwnerId: nextContext.masterOwnerId ?? nextContext.sellerId ?? current.masterOwnerId,
        prospectId: nextContext.prospectId ?? current.prospectId,
        threadKey: nextContext.threadKey ?? current.threadKey,
        contactMethodType: nextContext.contactMethodType ?? current.contactMethodType,
        contactMethodId: nextContext.contactMethodId ?? current.contactMethodId,
        opportunityId: nextContext.sourceView === 'inbox' && nextContext.opportunityId === undefined
          ? null
          : (nextContext.opportunityId ?? current.opportunityId),
      })
      publishingUniversalRef.current = true
      setUniversalEntityContextSnapshot(merged)
      return merged
    })

    const focusTarget = options?.focusView
      || (options?.openThread ? 'sms_thread' : undefined)
      || (nextContext.intent === 'open_queue' ? 'queue' : undefined)
      || (nextContext.intent === 'open_calendar' ? 'calendar' : undefined)
      || (nextContext.intent === 'focus_map' ? 'command_map' : undefined)

    if (focusTarget) {
      if (options?.preserveCurrentViews === false && (!isMobile || isRouteFullscreen)) {
        setSelectedWorkspaceViews([focusTarget])
      } else {
        focusWorkspaceView(focusTarget)
      }
    }

    if (options?.openThread) {
      focusWorkspaceView('sms_thread')
      if (isMobileInboxShell) setMobileThreadOpen(true)
    }
  }, [focusWorkspaceView, isMobile, isMobileInboxShell, isRouteFullscreen, selectFromExternalContext, threads])

  /**
   * SEED FROM THE LOCATOR ON MOUNT.
   *
   * Map, Pipeline, Calendar and Comp Intelligence all focus off the inbox
   * activeContext rather than a URL parameter, and every route change unmounts
   * this component - so arriving from a dock tap they booted with an empty
   * context and rendered the generic surface even though the operator had a
   * property selected moments earlier.
   *
   * Runs once, only when there is no context already, so it can never override
   * a live in-session selection or fight selectFromExternalContext.
   */
  /**
   * Seeded PER ROUTE, not once per mount.
   *
   * This component backs /inbox, /conversation, /map, /pipeline, /calendar and
   * /comp-intelligence, and React reuses the same instance across all of them — so a
   * once-per-mount seed ran exactly once, on the first of those routes the operator
   * happened to open, and never again.
   *
   * Measured consequence: select a seller in the Inbox, tap Comp Intelligence, and the
   * comp workspace rendered empty. activeContext still held the property, but the
   * workspace reads the SELECTED THREAD, and nothing re-established it for the newly
   * mounted workspace view. Re-seeding on the route key runs setActiveContext again,
   * which re-resolves the thread through findThreadForActiveContext and re-selects it.
   *
   * Re-seeding cannot fight a live selection: setActiveContext is also what PUBLISHES
   * the locator, so a newer in-session selection has already overwritten it and the two
   * agree by construction.
   */
  const locatorRouteKey = `${routeMode}:${initialWorkspaceView ?? 'default'}`
  const locatorSeededRef = useRef<string | null>(null)
  useEffect(() => {
    if (locatorSeededRef.current === locatorRouteKey) return
    const locator = readPropertyLocator()
    if (!locator) {
      // No locator yet — leave the ref alone so the next render can still seed once
      // a selection is published.
      return
    }
    locatorSeededRef.current = locatorRouteKey
    // The locator stores `string | null`; ActiveInboxContext uses
    // `string | undefined`. Normalise here rather than widening the context
    // type, which every other caller already satisfies.
    const orUndefined = (value: string | null) => value ?? undefined
    setActiveContext(
      {
        propertyId: orUndefined(locator.propertyId),
        threadKey: orUndefined(locator.threadKey),
        masterOwnerId: orUndefined(locator.masterOwnerId),
        sellerId: orUndefined(locator.masterOwnerId),
        prospectId: orUndefined(locator.prospectId),
        propertyAddress: orUndefined(locator.address),
        entityType: locator.propertyId ? 'property' : locator.masterOwnerId ? 'master_owner' : null,
        entityId: locator.propertyId || locator.masterOwnerId || null,
        sourceView: 'list',
      },
      { preserveCurrentViews: true },
    )
  }, [locatorRouteKey, setActiveContext])

  const resolveDealIntelThreadId = useCallback((): string | null => {
    /**
     * AN EXPLICIT REQUEST OUTRANKS WHATEVER IS ALREADY SELECTED.
     *
     * This began `if (active?.id) return active.id`, so when the Inbox already
     * had a thread selected the pending identity was never consulted at all.
     * Measured 2026-09-14: /deal-intelligence?property_id=278442634
     * (3016 Bellefontaine Ave, Kansas City) opened on Bertha A Daniels,
     * 1115 Nw 64th St, Miami — the thread that happened to be selected.
     *
     * The ambient selection is now the fallback, not the winner: an operator who
     * names a subject gets that subject.
     */
    const pending = peekPendingInboxDealIntelligenceIdentity()
    const active = selectedRef.current
    if (!pending && active?.id) return active.id

    if (pending) {
      const norm = (value: unknown) => {
        const text = String(value ?? '').trim()
        return text.length > 0 ? text.toLowerCase() : null
      }
      const wanted = {
        threadKey: norm(pending.threadKey),
        propertyId: norm(pending.propertyId),
        prospectId: norm(pending.prospectId),
        masterOwnerId: norm(pending.masterOwnerId),
      }
      const matches = (row: InboxWorkflowThread) => {
        const candidate = row as unknown as Record<string, unknown>
        // threadKey is the strongest identity; the rest are ordered by how
        // specific they are to one property.
        if (wanted.threadKey && norm(candidate.threadKey ?? row.id) === wanted.threadKey) return true
        if (wanted.propertyId && norm(candidate.propertyId) === wanted.propertyId) return true
        if (wanted.prospectId && norm(candidate.prospectId) === wanted.prospectId) return true
        if (wanted.masterOwnerId
          && norm(candidate.ownerId ?? candidate.masterOwnerId) === wanted.masterOwnerId) return true
        return false
      }
      const match = threads.find(matches) ?? filtered.find(matches) ?? null
      if (match?.id) return match.id

      /**
       * NO CONVERSATION FOR THE REQUESTED SUBJECT IS NOT AN INVITATION TO SHOW
       * A DIFFERENT ONE.
       *
       * Most properties have no inbox thread — 278442634 has none — and the
       * fallback below returns whatever sits first in the loaded list. That is
       * how an explicit request for a Kansas City property produced a Miami
       * seller's deal, which reads as "this is that property's data" and is
       * wrong in the most expensive possible way.
       *
       * Returning null keeps the requested identity in session storage for the
       * panel to seed from, and the panel shows its own no-opportunity state
       * instead of somebody else's conversation.
       */
      if (active?.id) return active.id
      return null
    }

    const fallback = filtered[0] ?? threads[0] ?? null
    return fallback?.id ?? null
  }, [filtered, threads])

  const selectThreadForDealIntel = useCallback((threadId: string) => {
    const match = threads.find((thread) => dealDeskThreadMatchesRef(thread, threadId))
      ?? filtered.find((thread) => dealDeskThreadMatchesRef(thread, threadId))
    if (!match) return false
    return selectThread(match)
  }, [filtered, selectThread, threads])

  const handleOpenDealIntelligence = useCallback((threadId?: string | null) => {
    const resolvedThreadId = threadId || resolveDealIntelThreadId()
    const pendingIdentity = peekPendingInboxDealIntelligenceIdentity()
    /*
     * DESKTOP: the real app, beside — never the embedded panel swap that trapped
     * the operator on the Map / classic Calendar hosts (no URL, no history).
     * The phone keeps its in-shell flow below unchanged.
     */
    if (isModernDesktop) {
      const thread = resolvedThreadId ? findThreadByRef(threads, resolvedThreadId) : null
      const row = (thread ?? {}) as unknown as Record<string, unknown>
      const outcome = openRealDealIntelligence({
        propertyId: String(thread?.propertyId ?? row.property_id ?? pendingIdentity?.propertyId ?? '').trim() || null,
        threadKey: String(thread?.threadKey ?? pendingIdentity?.threadKey ?? '').trim() || null,
        masterOwnerId: String(thread?.ownerId ?? pendingIdentity?.masterOwnerId ?? '').trim() || null,
        address: thread ? resolveThreadAddressLine(thread) || null : null,
      })
      if (outcome !== 'unavailable') {
        clearPendingInboxDealIntelligence()
        clearPendingInboxDealIntelligenceIdentity()
        return
      }
    }
    /**
     * A PROPERTY WITH NO CONVERSATION STILL HAS A DEAL.
     *
     * This returned early whenever the pending subject resolved to no thread,
     * so tapping "Open Deal Intelligence" on such a property left the operator
     * on the thread list with no explanation. Most properties are in that
     * state -- 128,269 of 169,802 have no master owner at all, and the property
     * I verified with (213232962, 1537 N Laurel Ave) has 0 threads against
     * 278477219's 2, which is the only reason the latter appeared to work.
     *
     * The panel does not need a thread: the deal context hydrates from
     * `active.propertyId` via getDealContextByProperty when the thread lookup
     * finds nothing. So open it and let it resolve the property, rather than
     * refusing. The early return was protecting against substituting somebody
     * else's conversation -- that protection lives in resolveDealIntelThreadId,
     * which returns null instead of filtered[0], and is unaffected.
     */
    const hasSubject = Boolean(resolvedThreadId) || Boolean(
      pendingIdentity?.propertyId
      || pendingIdentity?.prospectId
      || pendingIdentity?.masterOwnerId
      || pendingIdentity?.threadKey,
    )
    if (resolvedThreadId) {
      selectThreadForDealIntel(resolvedThreadId)
    } else if (!hasSubject && peekPendingInboxDealIntelligence()) {
      return
    }
    if (isMobile && !isRouteFullscreen) {
      setSelectedWorkspaceViews((current) => (
        current.length > 1 && current.includes('deal_intelligence')
          ? current
          : cloneDefaultWorkspaceViews()
      ))
      setWorkspaceWidthOverrides(cloneDefaultWorkspaceWidths())
      if (hasSubject) {
        setMobileThreadOpen(true)
        setMobileIntelOpen(true)
        clearPendingInboxDealIntelligence()
        // The identity is NOT cleared alongside the flag when there is no
        // thread: it is the only thing that names the subject, and the panel
        // reads it while hydrating the property.
        if (resolvedThreadId) clearPendingInboxDealIntelligenceIdentity()
      }
      return
    }
    setWorkspaceWidthOverrides({})
    setSelectedWorkspaceViews(['deal_intelligence'])
    clearPendingInboxDealIntelligence()
  }, [isMobile, isModernDesktop, isRouteFullscreen, resolveDealIntelThreadId, selectThreadForDealIntel, threads])

  // Close Deal Intelligence and return to the thread list. Counterpart to the
  // open event: the dock fires this when Inbox is tapped while the panel is
  // already showing, which is otherwise a dead navigation (/inbox onto /inbox).
  useEffect(() => {
    const onCloseDealIntel = () => {
      setMobileIntelOpen(false)
      setSelectedWorkspaceViews((current) => (
        current.length === 1 && current[0] === 'deal_intelligence'
          ? cloneDefaultWorkspaceViews()
          : current
      ))
      setWorkspaceWidthOverrides(cloneDefaultWorkspaceWidths())
    }
    window.addEventListener(CLOSE_INBOX_DEAL_INTEL_EVENT, onCloseDealIntel)
    return () => window.removeEventListener(CLOSE_INBOX_DEAL_INTEL_EVENT, onCloseDealIntel)
  }, [])

  useEffect(() => {
    const onOpenDealIntel = () => {
      handleOpenDealIntelligence(resolveDealIntelThreadId())
    }
    window.addEventListener(OPEN_INBOX_DEAL_INTEL_EVENT, onOpenDealIntel)
    if (peekPendingInboxDealIntelligence()) {
      onOpenDealIntel()
    }
    return () => window.removeEventListener(OPEN_INBOX_DEAL_INTEL_EVENT, onOpenDealIntel)
  }, [handleOpenDealIntelligence, resolveDealIntelThreadId])

  useEffect(() => {
    if (!peekPendingInboxDealIntelligence()) return
    const threadId = resolveDealIntelThreadId()
    if (!threadId) return
    handleOpenDealIntelligence(threadId)
  }, [filtered, handleOpenDealIntelligence, resolveDealIntelThreadId, threads])

  const handleOpenSellerAutomation = useCallback((threadId?: string | null) => {
    const match = threadId
      ? threads.find((thread) => dealDeskThreadMatchesRef(thread, threadId))
      : selectedRef.current
    const thread = match || selectedRef.current
    if (!thread) return
    openSellerAutomationStudioFromEntity({
      propertyId: thread.propertyId || canonicalSelectedContext?.identity?.property_id || null,
      prospectId: thread.prospectId || canonicalSelectedContext?.identity?.prospect_id || null,
      masterOwnerId: thread.ownerId || canonicalSelectedContext?.identity?.master_owner_id || null,
      // Seller Automation applies this as `thread_id=eq.<value>` against
      // `seller_automation_execution_steps`, so it needs a thread-state key, NOT the Deal
      // Desk selection key — a composite `ct:…` key can never satisfy an equality filter.
      // `resolveThreadRouteKey` prefers the canonical phone, which is that contract.
      threadKey: resolveThreadRouteKey(resolveDealDeskThreadReference(thread)),
      preservePath: true,
    })
    setWorkspaceWidthOverrides({})
    setSelectedWorkspaceViews(['workflow_studio'])
  }, [canonicalSelectedContext, threads])

  useEffect(() => {
    setLayoutState((current) => {
      const next = { ...current }
      next.mapMode = 'off'
      next.inboxMode = 'default'
      next.leftPanelMode = 'default'
      next.rightPanelMode = 'default'
      return next
    })
  }, [selectedWorkspaceViews])

  const prevSelectedIdRef = useRef<string | null>(null)
  const selectNonceRef = useRef(0)
  const pendingUncachedSelectRef = useRef<{ cacheKey: string; nonce: number } | null>(null)

  // This effect fires ONLY when the thread key (string) changes — NOT on every inbox refresh.
  // selectedRef.current always has the latest thread object without being in the dep array.
  // Messages are fetched and committed IMMEDIATELY, independent of context/intelligence.
  useEffect(() => {
    const thread = selectedRef.current
    if (!thread || !selectedKeyForEffect) {
      /**
       * DD-017 / §J. This branch used to run on *every* bucket switch, because the switch
       * nulled the selection first — wiping `selectedMessages`, `threadContext`,
       * `threadIntelligence` and `dealContext` for a conversation whose data was valid and
       * cached, and blanking the center and right panels.
       *
       * Bucket switches no longer clear the selection, so reaching here now means the
       * selection was genuinely dropped. Even then we only tear the panels down when the
       * workspace has never held a valid selection; otherwise the last hydrated
       * conversation stays on screen behind the empty-selection affordance.
       */
      // Read through refs, not the render-time closure: this effect's dep list is
      // `[DEV, selectedKeyForEffect, messageRefetchKey, selectionVersion]`, so a closure
      // capture would go stale whenever `showGlobalEmptyWorkspace` changes from a list
      // reconcile without the selection key changing — and the confirmed-empty cleanup
      // would then never run.
      if (showGlobalEmptyWorkspaceRef.current) {
        setSelectedMessages([])
        setHasOlderMessages(false)
        setOlderMessagesLoading(false)
        setThreadContext(null)
        setThreadIntelligence(null)
        if (!hasEntityAnchor(effectiveActiveContextRef.current)) {
          setDealContext(null)
        }
        setThreadTranslations({})
        setThreadViewMode('original')
        setDetectedThreadLanguage(null)
      }
      setMessagesLoading(false)
      setContextLoading(false)
      prevSelectedIdRef.current = null
      return
    }

    const plan = planThreadSelect({
      thread,
      selectedKey: selectedKeyForEffect,
      conversationThreadId: getConversationThreadIdForThread(thread),
      messageRefetchKey,
      messageCache: messageCacheRef.current,
      dealContextFallback: normalizeDealContext(thread as unknown as Record<string, unknown>),
      threadContextSeed: buildThreadContextFromThread(thread),
      intelligenceSeed: (thread ?? null) as unknown as ThreadIntelligenceRecord,
    })
    if (!plan) return

    if (plan.clearMessageCache) delete messageCacheRef.current[plan.cacheKey]
    const cachedMessages = [...plan.immediate.cachedMessages]
    const cacheKey = plan.cacheKey
    prevSelectedIdRef.current = thread.id
    const selectStarted = performance.now()

    setThreadTranslations({})
    setThreadViewMode('original')
    setDetectedThreadLanguage(null)
    setDealContext(plan.immediate.dealContextFallback)
    setSelectedMessages(plan.immediate.selectedMessages)
    setMessagesLoading(plan.immediate.messagesLoading)
    setHasOlderMessages(false)
    setOlderMessagesLoading(false)
    setContextLoading(plan.immediate.contextLoading)
    setThreadContext(plan.immediate.threadContextSeed)
    setThreadIntelligence(plan.immediate.intelligenceSeed)

    if (DEV) console.log('[SMOOTH_THREAD_SELECT]', { key: selectedKeyForEffect, refetch: messageRefetchKey > 0, cacheHit: plan.telemetry.cacheHit })

    let cancelled = false
    /**
     * Request-generation protection (§C.1). Every primary fetch for this selection runs
     * under one guard token bound to `(selectionKey, selectionVersion)`. A response may
     * only commit if `guard.accept` still recognises the token, so an A → B → A sequence
     * cannot let the first A response land on the second A selection.
     */
    const { token: hydrationToken, signal: hydrationSignal } = selectionGuard.begin(
      DEAL_DESK_RESOURCES.conversation,
      { selectionKey: selectedKeyForEffect, selectionVersion },
    )
    // Publish here as well as at the settle points: a superseded request is counted as
    markDealDeskGuardStats(selectionGuard.stats())
    const controller = { signal: hydrationSignal }
    /**
     * Called once per resolved (or rejected) primary fetch.
     *
     * The guard is consulted FIRST, before the local `cancelled` flag. `buildIsStillSelected`
     * short-circuits on `cancelled`, which meant a superseded response never reached the
     * guard and every stale rejection went uncounted — the first runtime-verification pass
     * showed `staleRejections: 0` alongside `abortedRequests: 6`. Protection was working;
     * the measurement was blind.
     */
    const isStillSelected = () => {
      const acceptedByGuard = selectionGuard.accept(hydrationToken)
      // Publish here rather than from a render effect: responses settle long after the
      // selection changed, so a render effect would only ever sample pre-response counters.
      markDealDeskGuardStats(selectionGuard.stats())
      if (!acceptedByGuard || cancelled) return false
      const active = selectedRef.current
      if (!active) return false
      return resolveMessageCacheKeyForThread(active) === selectedKeyForEffect
    }

    markThreadSelectTelemetry({
      cacheHit: plan.telemetry.cacheHit,
      cacheApplyMs: plan.telemetry.cacheApplyMs,
      selectMs: plan.telemetry.cacheApplyMs,
    })

    void executeThreadSelectFetches(
      plan,
      createThreadSelectHandlers(thread, {
        cachedMessages,
        onDossierStart: markDossierParallelStarted,
        shouldMeasureUncached: () => {
          const pending = pendingUncachedSelectRef.current
          return Boolean(
            pending
            && pending.cacheKey === selectedKeyForEffect
            && pending.nonce === selectNonceRef.current,
          )
        },
      }),
      isStillSelected,
      controller.signal,
      {
        onTelemetry: ({ phase }) => {
          if (phase === 'messages' && pendingUncachedSelectRef.current?.cacheKey === selectedKeyForEffect) {
            pendingUncachedSelectRef.current = null
          }
        },
        onMessages: (result) => {
          if (result.messages.length > 0 && !result.integrityBlocked) {
            messageCacheRef.current[cacheKey] = result.messages
          }
          setMessageFetchDegraded(Boolean(result.fetchFailed))
          setSelectedMessages(result.messages)
          setHasOlderMessages(result.hasMore)
          setMessagesLoading(false)
          const deliveredByBody = new Set(
            result.messages
              .filter((message) => message.direction === 'outbound' && String(message.deliveryStatus || '').toLowerCase() === 'delivered')
              .map((message) => String(message.body || '').trim().toLowerCase()),
          )
          if (deliveredByBody.size > 0) {
            setPendingMessagesByThread((current) => {
              const currentThreadPending = current[thread.id] ?? []
              const unresolved = currentThreadPending.filter((pending) => !deliveredByBody.has(String(pending.body || '').trim().toLowerCase()))
              if (unresolved.length === currentThreadPending.length) return current
              return { ...current, [thread.id]: unresolved }
            })
          }
        },
        onHydration: (result) => {
          if (result.messages.length > 0) {
            messageCacheRef.current[cacheKey] = result.messages
            setSelectedMessages((current) => (current.length > 0 ? current : result.messages))
            setHasOlderMessages(result.hasMore)
            setMessagesLoading(false)
          }
          if (result.dealContext) {
            setDealContext(result.dealContext)
            dealContextCacheRef.current[cacheKey] = result.dealContext
            const hydratedContext = buildThreadContextFromDealContext(result.dealContext)
            if (hydratedContext) setThreadContext(hydratedContext)
          }
          if (result.intelligence) {
            setThreadIntelligence({
              ...((thread ?? {}) as unknown as ThreadIntelligenceRecord),
              ...result.intelligence,
            })
          }
          setContextLoading(false)
        },
        onDossier: (result) => {
          if (result.dealContext) {
            setDealContext(result.dealContext)
            dealContextCacheRef.current[cacheKey] = result.dealContext
            const dossierContext = buildThreadContextFromDealContext(result.dealContext)
            if (dossierContext) setThreadContext(dossierContext)
          }
          if (result.intelligence) {
            setThreadIntelligence((current) => ({ ...(current ?? {}), ...result.intelligence }))
          }
          setContextLoading(false)
        },
        onThreadContext: (result) => {
          if (result.context) setThreadContext(result.context)
        },
      },
    ).then(({ parallelStarted }) => {
      const prior = getInboxProof()
      markThreadSelectTelemetry({
        cacheHit: plan.telemetry.cacheHit || prior.lastThreadSelectCacheHit === true,
        cacheApplyMs: plan.telemetry.cacheHit
          ? plan.telemetry.cacheApplyMs
          : (prior.lastThreadSelectCacheApplyMs ?? plan.telemetry.cacheApplyMs),
        selectMs: performance.now() - selectStarted,
        parallelFetchStarted: parallelStarted,
      })
    }).catch((err) => {
      // A failure must not erase whatever was already valid: fall back to the cached
      // messages for this thread rather than committing an empty list (§J).
      if (!cancelled && selectionGuard.isCurrent(hydrationToken)) {
        console.error('[MESSAGES_FETCH_ERROR]', selectedKeyForEffect, err)
        setMessageFetchDegraded(true)
        if (cachedMessages.length > 0) setSelectedMessages(cachedMessages)
        setMessagesLoading(false)
      }
    })

    return () => {
      cancelled = true
      // Invalidate the token and cancel the in-flight requests. The outcome is
      // deliberately NOT settled here: at cleanup time this token is still the current
      // generation, so calling `accept` would record a superseded request as accepted.
      selectionGuard.abortResource(DEAL_DESK_RESOURCES.conversation)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [DEV, selectedKeyForEffect, messageRefetchKey, selectionVersion])

  useEffect(() => {
    if (!selectedKeyForEffect || !messageFetchDegraded) return

    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const schedule = (delayMs = 3000) => {
      if (cancelled) return
      timer = setTimeout(() => { void probe() }, delayMs)
    }

    const probe = async () => {
      const health = await getBackendHealth()
      if (cancelled) return
      if (health.ok && (health.data?.status === 'ok' || health.data?.ok === true)) {
        setMessageFetchDegraded(false)
        setMessageRefetchKey((key) => key + 1)
        return
      }
      schedule()
    }

    schedule(1500)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [messageFetchDegraded, selectedKeyForEffect])

  const handleLoadOlderMessages = useCallback(async () => {
    const thread = selectedRef.current
    if (!thread || !selectedKeyForEffect || olderMessagesLoading) return
    const requestKey = selectedKeyForEffect
    setOlderMessagesLoading(true)
    try {
      const page = await getThreadMessagesPageForThread(thread, {
        offset: selectedMessages.length,
        maxMessages: 50,
      })
      const activeConversationId = selectedRef.current
        ? (getConversationThreadIdForThread(selectedRef.current) || selectedRef.current.threadKey || selectedRef.current.id)
        : null
      if (activeConversationId !== requestKey) return
      setSelectedMessages((current) => dedupeMessages([...page.messages, ...current]))
      setHasOlderMessages(page.pagination.hasMore)
      messageCacheRef.current[requestKey] = dedupeMessages([
        ...page.messages,
        ...(messageCacheRef.current[requestKey] ?? []),
      ])
    } catch (err) {
      if (DEV) console.warn('[InboxPage load older messages failed]', { threadKey: requestKey, err })
    } finally {
      setOlderMessagesLoading(false)
    }
  }, [DEV, olderMessagesLoading, selectedKeyForEffect, selectedMessages.length])

  useEffect(() => {
    if (!selectedKeyForEffect || data.dataMode !== 'live') return
    if (!hasSupabaseEnv) return

    const selected = selectedRef.current
    if (!selected) return

    const selectedKey = selectedKeyForEffect
    const selectedPhone = selected.canonicalE164 || selected.phoneNumber || ''
    const selectedOwnerId = selected.ownerId || ''
    const selectedPropertyId = selected.propertyId || ''
    const selectedProspectId = selected.prospectId || ''
    /*
     * The connection state is read through a ref. It used to be a dependency
     * of this effect, so every realtime status flip (reconnecting -> live)
     * tore this channel down and rebuilt it -- and an inbound that landed in
     * that gap never reached the open conversation.
     */
    const isSelectedPollDegraded = () => shouldRunSelectedThreadPoll(connectionStateRef.current ?? 'live')
    const supabase = getSupabaseClient()
    let refreshTimer: ReturnType<typeof setTimeout> | null = null
    let pollController: AbortController | null = null
    let pollInFlight = false
    /*
     * §3 — A REALTIME EVENT MUST MOVE THE BADGES, NOT JUST THE ROWS.
     *
     * This refreshed the LIST only. So when canonical state changed, the rows
     * updated and every category count stayed exactly where it was until some
     * unrelated fetch happened to run. Measured by archiving a thread and
     * watching: Archived should have gone 69 -> 70 and All 9710 -> 9709, and
     * neither moved.
     *
     * Counts and rows are two projections of the same change, so they refresh
     * together, behind the same 200ms coalescing window -- a burst of events
     * still costs one refresh of each.
     */
    const scheduleRefreshInbox = () => {
      if (refreshTimer) return
      refreshTimer = setTimeout(() => {
        refreshTimer = null
        void refreshInbox()
        void refreshInboxCounts()
      }, 200)
    }

    const mergeRealtimeMessage = (incoming: ThreadMessage) => {
      messageCacheRef.current[selectedKey] = dedupeMessages([
        ...(messageCacheRef.current[selectedKey] ?? []),
        incoming,
      ])
      commitDashboardMessages(selectedKey, [incoming], {
        source: 'selected_thread_realtime',
      })

      setSelectedMessages((current) => {
        return dedupeMessages([...current, incoming])
      })
    }

    const belongsToSelection = (row: Record<string, unknown>) => {
      const rowConversationThreadId = String(row.conversation_thread_id ?? row.conversationThreadId ?? '').trim()
      const rowThreadKey = String(row.thread_key ?? row.threadKey ?? '').trim()
      const rowFrom = String(row.from_phone_number ?? '').trim()
      const rowTo = String(row.to_phone_number ?? '').trim()
      const rowOwnerId = String(row.master_owner_id ?? '').trim()
      const rowPropertyId = String(row.property_id ?? '').trim()
      const rowProspectId = String(row.prospect_id ?? '').trim()
      const phoneMatches = Boolean(selectedPhone && (rowFrom === selectedPhone || rowTo === selectedPhone || rowThreadKey === selectedPhone))
      if (rowConversationThreadId && rowConversationThreadId === selectedKey) return true
      if (rowThreadKey && rowThreadKey === selectedKey) return true
      if (selectedProspectId && phoneMatches && rowProspectId === selectedProspectId) return true
      if (selectedPropertyId && phoneMatches && rowPropertyId === selectedPropertyId) return true
      if (selectedOwnerId && phoneMatches && rowOwnerId === selectedOwnerId) return true
      if (!selectedProspectId && !selectedPropertyId && !selectedOwnerId && phoneMatches) return true
      return false
    }

    /*
     * The open conversation's channel re-joins like the list's: on
     * CHANNEL_ERROR / TIMED_OUT / CLOSED (backoff), on page return, reconnect
     * and token refresh -- and each re-join reads the thread once to pick up
     * whatever arrived while it was down.
     */
    let channel: ReturnType<typeof supabase.channel> | null = null
    let channelGeneration = 0
    let retryAttempt = 0
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    let resubscribeDebounce: ReturnType<typeof setTimeout> | null = null
    let disposed = false
    const subscribeSelectedChannel = (reason: string) => {
    if (disposed) return
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
    if (channel) { const previous = channel; channel = null; void supabase.removeChannel(previous) }
    const generation = ++channelGeneration
    const isRejoin = generation > 1
    channel = supabase
      .channel(uniqueChannelName(`nexus-inbox-thread-${selectedKey}`))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'message_events' }, (payload) => {
        console.log('[InboxPage realtime message_events]', { eventType: payload.eventType, threadKey: selectedKey })
        const row = (payload.new ?? payload.old ?? {}) as Record<string, unknown>
        if (!belongsToSelection(row)) return
        if (DEV) {
          console.log('[InboxPage realtime message append]', {
            threadKey: selectedKey,
            eventType: payload.eventType,
            messageId: row.id ?? null,
          })
        }
        if (payload.eventType === 'DELETE') {
          setSelectedMessages((current) => current.filter((message) => message.id !== String(row.id ?? '')))
          return
        }
        const incoming = toThreadMessage(row)
        mergeRealtimeMessage(incoming)
        logRealtimePatchApplied({
          table: 'message_events',
          eventType: payload.eventType,
          threadKey: selectedKey,
          patchKeys: ['messagesByThreadId'],
          messageId: incoming.id,
        })

        // Remove any pending optimistic message that this confirmed event supersedes
        const rowCsid = String((row.metadata as Record<string, unknown> | null)?.client_send_id ?? '').trim()
        const rowQueueId = String(row.queue_id ?? '').trim()
        if (rowCsid || rowQueueId) {
          setPendingMessagesByThread((current) => {
            const currentThreadPending = current[selected.id] ?? []
            if (currentThreadPending.length === 0) return current
            const filtered = currentThreadPending.filter((pending) => {
              const pendingCsid = String(pending.developerMeta?.client_send_id ?? '').trim()
              const pendingQueueId = String(pending.developerMeta?.queue_id ?? '').trim()
              if (rowCsid && pendingCsid && pendingCsid === rowCsid) return false
              if (rowQueueId && pendingQueueId && pendingQueueId === rowQueueId) return false
              return true
            })
            if (filtered.length === currentThreadPending.length) return current
            console.log('[MessageLifecycle] event merged — pending removed', { rowCsid, rowQueueId, removedCount: currentThreadPending.length - filtered.length })
            return { ...current, [selected.id]: filtered }
          })
        }
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'send_queue' }, (payload) => {
        console.log('[InboxPage realtime send_queue]', { eventType: payload.eventType, threadKey: selectedKey })
        const row = (payload.new ?? payload.old ?? {}) as Record<string, unknown>
        if (!belongsToSelection(row)) return

        const queueId = String(row.id ?? row.queue_id ?? '').trim()
        // A row whose carrier outcome is unknown is stored 'failed': never show it as one.
        const unconfirmed = isOutcomeUnknown(row)
        const nextStatus = unconfirmed ? 'unconfirmed' : String(row.queue_status ?? row.status ?? 'pending').trim().toLowerCase()
        const rowCsid = String((row.metadata as Record<string, unknown> | null)?.client_send_id ?? '').trim()
        if (deskModeRef.current && payload.new) upsertDeskQueueRow(selectedKey, row)

        setPendingMessagesByThread((current) => {
          const currentThreadPending = current[selected.id] ?? []
          if (currentThreadPending.length === 0) return current
          let changed = false
          const nextPending = currentThreadPending.map((message) => {
            const messageQueueId = String(message.developerMeta?.queue_id ?? '').trim()
            const messageCsid = String(message.developerMeta?.client_send_id ?? '').trim()
            const sameQueue = queueId && messageQueueId && messageQueueId === queueId
            const sameCsid = rowCsid && messageCsid && messageCsid === rowCsid
            const sameBody = String(row.message_body ?? row.message_text ?? '').trim() && String(row.message_body ?? row.message_text ?? '').trim() === message.body.trim()
            if (!sameQueue && !sameCsid && !sameBody) return message
            changed = true
            if (DEV) console.log('[MessageLifecycle] queue status update', { matchedBy: sameQueue ? 'queue_id' : sameCsid ? 'client_send_id' : 'body', nextStatus })
            return {
              ...message,
              deliveryStatus: nextStatus || message.deliveryStatus,
              rawStatus: nextStatus || message.rawStatus,
              error: unconfirmed ? null : String(row.failed_reason ?? row.failure_reason ?? '').trim() || message.error,
              developerMeta: {
                ...(message.developerMeta ?? {}),
                queue_id: queueId || String(message.developerMeta?.queue_id ?? ''),
                ...(rowCsid ? { client_send_id: rowCsid } : {}),
              },
            }
          })
          return changed ? { ...current, [selected.id]: dedupeMessages(nextPending) } : current
        })
        patchDashboardThread(selectedKey, {
          deliveryStatus: nextStatus,
          latestDeliveryStatus: nextStatus,
          queueId,
        }, {
          source: 'selected_thread_realtime',
          table: 'send_queue',
          eventType: payload.eventType,
        })
        logRealtimePatchApplied({
          table: 'send_queue',
          eventType: payload.eventType,
          threadKey: selectedKey,
          patchKeys: ['deliveryStatus', 'latestDeliveryStatus', 'queueId'],
          queueId,
        })
      })
      /*
       * §10 — THE DEAD BINDING THAT SILENTLY KILLED REALTIME.
       *
       * A third `.on(postgres_changes, table: 'operator_thread_state')` used to
       * sit here. That table is not in the supabase_realtime publication, is
       * empty, and the handler read inbox_category / detected_intent /
       * thread_stage -- none of which are even columns on it. Dead three ways.
       *
       * It was not merely useless. Binding an UNPUBLISHED table silently
       * disables every other binding on the same channel, while the channel
       * still reports SUBSCRIBED. Measured against this project:
       *
       *   inbox_thread_state only            SUBSCRIBED  events=1
       *   + operator_thread_state (as here)  SUBSCRIBED  events=0
       *
       * So message_events and send_queue above received NOTHING, and the
       * Inbox's realtime has never worked -- the surface stayed current only
       * because of the polling fallbacks below. The channel's own status was
       * the reason this went unnoticed: it reports success either way.
       *
       * Do not re-add a binding without confirming the table is published.
       */
      .subscribe((status) => {
        // removeChannel() reports CLOSED for the channel we replaced: ignore it.
        if (disposed || generation !== channelGeneration) return
        if (status === 'SUBSCRIBED') {
          retryAttempt = 0
          if (isRejoin) pollSelectedMessages(true)
        } else if (isDeadChannelStatus(status) && !retryTimer) {
          const delay = realtimeRetryDelayMs(retryAttempt)
          retryAttempt += 1
          retryTimer = setTimeout(() => {
            retryTimer = null
            subscribeSelectedChannel('channel_retry')
          }, delay)
        }
        if (DEV) console.log('[InboxPage selected thread realtime]', { status, reason, generation, threadKey: selectedKey })
      })
    }

    /*
     * The list-level channel (message_events / inbox_thread_state / send_queue
     * -> row patch + trailing reconcile) lives in useInboxData. A second,
     * per-selection copy used to be opened here through subscribeToInboxRealtime:
     * five more channels per selected thread, two on unpublished tables, and a
     * list refetch 200ms after every event -- which read the read model before
     * inbox_thread_state caught up and replaced the live row with the old one.
     */

    const pollSelectedMessages = (force = false) => {
      if ((!force && !isSelectedPollDegraded()) || document.hidden || pollInFlight) return
      markSelectedPollTick()
      pollInFlight = true
      pollController = new AbortController()
      getThreadMessagesForThread(selected, { signal: pollController.signal, maxMessages: 50 }).then((messages) => {
        if (!messages.length) return
        commitDashboardMessages(selectedKey, messages, {
          source: 'selected_thread_polling',
          connectionState: connectionStateRef.current ?? null,
        })
        messageCacheRef.current[selectedKey] = dedupeMessages([
          ...(messageCacheRef.current[selectedKey] ?? []),
          ...messages,
        ])
        setSelectedMessages((current) => {
          const merged = dedupeMessages([...current, ...messages])
          if (merged.length > current.length) scheduleRefreshInbox()
          return merged
        })
      }).catch((err) => {
        if ((err as { name?: string })?.name === 'AbortError') return
        if (DEV) console.warn('[InboxPage selected message poll failed]', { threadKey: selectedKey, err })
      }).finally(() => {
        pollInFlight = false
      })
    }
    subscribeSelectedChannel('select')

    // Degraded: read the open thread every 30s. Healthy: every 60s anyway,
    // because a joined channel can be silent during a server-side CDC outage.
    const selectedPollScheduler = createIntervalScheduler({
      intervalMs: POLL_INTERVAL_SELECTED_MS,
      shouldRun: () => isSelectedPollDegraded() && !document.hidden && !pollInFlight,
      onTick: () => pollSelectedMessages(),
    })
    const selectedSafetyScheduler = createIntervalScheduler({
      intervalMs: SELECTED_THREAD_SAFETY_POLL_MS,
      shouldRun: () => !isSelectedPollDegraded() && !document.hidden && !pollInFlight,
      onTick: () => pollSelectedMessages(true),
    })
    const stopResubscribeTrigger = createRealtimeResubscribeTrigger({
      doc: document,
      win: window,
      subscribeAuth: (listener) => {
        const { data: authData } = supabase.auth.onAuthStateChange((event) => listener(event))
        return () => authData.subscription.unsubscribe()
      },
      onResubscribe: (reason) => {
        if (resubscribeDebounce) clearTimeout(resubscribeDebounce)
        resubscribeDebounce = setTimeout(() => {
          resubscribeDebounce = null
          retryAttempt = 0
          subscribeSelectedChannel(reason)
        }, 500)
      },
    })

    return () => {
      disposed = true
      if (refreshTimer) clearTimeout(refreshTimer)
      if (retryTimer) clearTimeout(retryTimer)
      if (resubscribeDebounce) clearTimeout(resubscribeDebounce)
      selectedPollScheduler.stop()
      selectedSafetyScheduler.stop()
      stopResubscribeTrigger()
      pollController?.abort()
      if (channel) void supabase.removeChannel(channel)
      channel = null
    }
  }, [DEV, data.dataMode, refreshInbox, selectedKeyForEffect, upsertDeskQueueRow])

  const handleTranslateThread = useCallback(async () => {
    if (!threadHasInboundMessages) return

    const inboundMessages = selectedMessages
      .filter((message) => message.direction === 'inbound' && message.body.trim().length > 0)

    if (inboundMessages.length === 0) return

    setThreadTranslationLoading(true)

    try {
      const uniqueBodies = Array.from(new Set(inboundMessages.map((message) => message.body.trim())))
      const translationByBody = new Map<string, string>()

      await Promise.all(uniqueBodies.map(async (body) => {
        const result = await translateText({
          text: body,
          sourceLanguage: sellerLanguageCode ?? undefined,
          targetLanguage: 'en',
          mode: 'thread',
        })
        translationByBody.set(body, result.translatedText)
        // Only store detected language if genuinely non-English — prevents English threads
        // from hiding the translate UI after detection sets sellerLanguageCode to 'en'
        if (result.detectedLanguage && !result.detectedLanguage.startsWith('en')) {
          setDetectedThreadLanguage(result.detectedLanguage.toLowerCase())
        }
      }))

      const nextTranslations: Record<string, string> = {}
      inboundMessages.forEach((message) => {
        const translated = translationByBody.get(message.body.trim())
        if (translated) {
          nextTranslations[message.id] = translated
        }
      })

      setThreadTranslations(nextTranslations)
      setThreadViewMode('translated')
      lcToast({
        title: 'Thread Translated',
        detail: `${Object.keys(nextTranslations).length} inbound messages translated to English`,
        severity: 'success',
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to translate thread messages'
      lcToast({
        title: 'Translation Failed',
        detail: message,
        severity: 'warning',
      })
    } finally {
      setThreadTranslationLoading(false)
    }
  }, [selectedMessages, sellerLanguageCode, threadHasInboundMessages])

  // Auto-translate inbound messages when a KNOWN non-English thread is selected.
  // Guard requires sellerLanguageCode to be set — null = unknown language, don't auto-translate
  // (prevents false English detection from hiding the translate UI for English threads).
  const autoTranslatedThreadRef = useRef<string | null>(null)
  useEffect(() => {
    if (!selected?.id || !sellerLanguageCode || isEnglishLanguage(sellerLanguageCode) || !threadHasInboundMessages) return
    if (autoTranslatedThreadRef.current === selected.id) return
    autoTranslatedThreadRef.current = selected.id
    const timer = setTimeout(() => { handleTranslateThread() }, 600)
    return () => clearTimeout(timer)
  }, [selected?.id, sellerLanguageCode, threadHasInboundMessages, handleTranslateThread])

  const handleTranslateDraft = useCallback(async (text: string) => {
    const trimmed = text.trim()
    if (!trimmed) return

    setDraftTranslationLoading(true)

    try {
      // Translate into the seller's language, detected — never assumed. The
      // thread's known language first; otherwise ask the translator to detect
      // it from the seller's own latest words (any language it knows).
      let detected = sellerLanguageCode
      if (!detected) {
        const latestInbound = [...selectedMessages].reverse().find((m) => m.direction === 'inbound' && m.body.trim())
        if (latestInbound) {
          try {
            const probe = await translateText({ text: latestInbound.body.slice(0, 500), sourceLanguage: 'auto', targetLanguage: 'en', mode: 'thread' })
            detected = normalizeLanguageCode(probe.detectedLanguage)
            if (detected) setDetectedThreadLanguage((current) => current ?? detected)
          } catch { /* detection failed — handled below */ }
        }
      }
      if (detected && isEnglishLanguage(detected)) {
        lcToast({ title: 'The seller writes in English', detail: 'Nothing to translate.', severity: 'info' })
        return
      }
      // Only when the seller has never written back is the language unknown;
      // then say so rather than translating silently.
      const targetLanguage = detected ?? 'es'
      if (!detected) {
        lcToast({ title: 'Translated to Spanish', detail: 'The seller hasn’t replied yet, so their language isn’t known.', severity: 'info' })
      }

      const result = await translateText({
        text: trimmed,
        sourceLanguage: 'en',
        targetLanguage,
        mode: 'draft',
      })

      if (result.detectedLanguage && !result.detectedLanguage.startsWith('en')) {
        setDetectedThreadLanguage((current) => current ?? result.detectedLanguage)
      }
      // Push translated text back to Composer via draftText prop.
      setDraftText(result.translatedText)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to translate draft'
      lcToast({
        title: 'Draft Translation Failed',
        detail: message,
        severity: 'warning',
      })
    } finally {
      setDraftTranslationLoading(false)
    }
  }, [sellerLanguageCode, selectedMessages, setDraftText])


  useEffect(() => {
    try {
      const layoutVersion = window.localStorage.getItem(DEAL_DESK_LAYOUT_VERSION_KEY)
      const shouldForceDealDesk = layoutVersion !== DEAL_DESK_LAYOUT_VERSION

      setSelectedWorkspaceKey(DEFAULT_WORKSPACE_KEY)
      let initialViews = loadPersistedWorkspaceViews(initialWorkspaceView, routeMode)
      let initialWidths = loadPersistedWorkspaceWidthOverrides(initialViews)
      if (shouldForceDealDesk && !isRouteFullscreen && initialWorkspaceView === undefined) {
        initialViews = cloneDefaultWorkspaceViews()
        initialWidths = {}
        window.localStorage.setItem(DEAL_DESK_LAYOUT_VERSION_KEY, DEAL_DESK_LAYOUT_VERSION)
      }
      setSelectedWorkspaceViews(initialViews)
      setWorkspaceWidthOverrides(initialWidths)

      if (!shouldForceDealDesk && !isRouteFullscreen && initialWorkspaceView === undefined) {
        const savedWorkspaceKey = window.localStorage.getItem('nx.inbox.selected-workspace') as NexusWorkspaceKey | null
        let savedViewsByWorkspace: Partial<Record<NexusWorkspaceKey, InboxWorkspaceView[]>> = {}
        try {
          const raw = window.localStorage.getItem(WORKSPACE_VIEWS_STORAGE_KEY)
          if (raw) savedViewsByWorkspace = JSON.parse(raw) as Partial<Record<NexusWorkspaceKey, InboxWorkspaceView[]>>
        } catch {}
        if (savedWorkspaceKey) {
          const preset = NEXUS_WORKSPACE_PRESETS.find((workspace) => workspace.key === savedWorkspaceKey)
          if (preset) {
            setSelectedWorkspaceKey(preset.key)
            const savedViews = savedViewsByWorkspace[preset.key]
            const restoredViews = Array.isArray(savedViews) && savedViews.length > 0
              ? savedViews.filter((view) => WORKSPACE_VIEW_OPTIONS.some((opt) => opt.key === view))
              : [...preset.views]
            const nextViews = normalizePersistedWorkspaceViews(preset.key, restoredViews)
            setSelectedWorkspaceViews(nextViews)
            initialViews = nextViews
            initialWidths = resolvePresetWidthOverrides(nextViews, preset.widths)
            setWorkspaceWidthOverrides(initialWidths)
          }
        }
        const savedOverrides = window.localStorage.getItem('nx.inbox.workspace-width-overrides')
        if (savedOverrides) {
          const parsed = JSON.parse(savedOverrides) as Partial<Record<InboxWorkspaceView, ViewWidthPercent>>
          setWorkspaceWidthOverrides(
            sanitizeWorkspaceWidthOverrides(
              initialViews,
              Object.keys(parsed).length > 0 ? parsed : initialWidths,
            ),
          )
        }
      }
      const savedMode = window.localStorage.getItem('nx.queue.mode') as QueueCommandMode | null
      const savedCaps = window.localStorage.getItem('nx.queue.caps')
      if (savedMode === 'paused' || savedMode === 'assisted' || savedMode === 'automatic') setQueueCommandMode(savedMode)
      if (savedCaps) {
        const parsed = JSON.parse(savedCaps) as Partial<QueueCommandCaps>
        setQueueCommandCaps((current) => ({ ...current, ...parsed }))
      }
    } catch {}
  }, [])

  const refreshQueueControl = useCallback(async () => {
    const res = await getQueueControlSettings()
    if (!res.ok) return null
    const d = res.data?.diagnostics as CampaignControlDiagnostics | undefined
    if (!d) return null
    setQueueControlDiagnostics(d)
    setQueueCommandMode(queueModeFromControl(d))
    setQueueCommandCaps((current) => ({
      ...current,
      sends_per_run: Math.max(1, Number(d.queue_run_limit || d.max_batch_size || current.sends_per_run)),
      max_per_number_per_day: Math.max(1, Number(d.queue_per_number_cap || d.queue_sender_throttle || d.per_number_cap || current.max_per_number_per_day)),
      max_per_market_per_hour: Math.max(1, Number(d.queue_market_cap || d.queue_market_throttle || d.market_cap || current.max_per_market_per_hour)),
    }))
    return d
  }, [])

  useEffect(() => {
    try {
      window.localStorage.setItem('nx.queue.mode', queueCommandMode)
      window.localStorage.setItem('nx.queue.caps', JSON.stringify(queueCommandCaps))
    } catch {}
  }, [queueCommandCaps, queueCommandMode])

  useEffect(() => {
    if (!workspaceWidthsPersistReadyRef.current) {
      workspaceWidthsPersistReadyRef.current = true
      return
    }
    try {
      window.localStorage.setItem('nx.inbox.workspace-width-overrides', JSON.stringify(workspaceWidthOverrides))
    } catch {}
  }, [workspaceWidthOverrides])

  useEffect(() => {
    try {
      window.localStorage.setItem('nx.inbox.selected-workspace', selectedWorkspaceKey)
    } catch {}
  }, [selectedWorkspaceKey])

  useEffect(() => {
    try {
      window.localStorage.setItem(MAP_VISUAL_PRESET_STORAGE_KEY, commandMapTheme)
    } catch {}
  }, [commandMapTheme])

  useEffect(() => {
    const sync = () => {
      const settings = loadSettings()
      const resolvedThemeId = resolveDataThemeAttr(settings.nexusTheme) as NexusGlobalThemeId
      setActiveNexusThemeId(resolvedThemeId)
      setActiveAccentPalette(settings.accentPalette)
      setLayoutState((current) => {
        const nextTheme = resolvedThemeId === 'light' ? 'light' : 'dark'
        
        return current.theme === nextTheme ? current : { ...current, theme: nextTheme }
      })
    }
    sync()
    return subscribeSettings(sync)
  }, [])

  const refreshQueueHealth = useCallback(async () => {
    setQueueProcessorHealthLoading(true)
    const snapshot = await getQueueProcessorHealth()
    setQueueProcessorHealth(snapshot)
    setQueueProcessorHealthLoading(false)
    return snapshot
  }, [])

  const runQueueCommand = useCallback(async (
    actionKey: string,
    endpoint: string,
    options?: {
      body?: Record<string, unknown>
      successTitle?: string
      successDetail?: (payload: any) => string
    },
  ) => {
    setQueueCommandActionLoading(actionKey)
    try {
      const path = endpoint.startsWith('/') ? endpoint : `/${endpoint}`
      const result = await callBackend<any>(path, {
        method: 'POST',
        body: JSON.stringify(options?.body ?? {}),
      })
      if (!result.ok) {
        throw new Error(String(result.error || result.message || 'Queue action failed'))
      }
      const payload = result.data || {}
      if (payload?.ok === false) {
        throw new Error(String(payload?.error || 'Queue action failed'))
      }
      await refreshQueueHealth()
      await refreshQueueControl()
      lcToast({
        title: options?.successTitle || 'Queue Updated',
        detail: options?.successDetail ? options.successDetail(payload) : 'Queue action completed successfully.',
        severity: 'success',
      })
      return payload
    } catch (error) {
      lcToast({
        title: 'Queue Action Failed',
        detail: error instanceof Error ? error.message : 'Unknown queue action error',
        severity: 'critical',
      })
      throw error
    } finally {
      setQueueCommandActionLoading(null)
    }
  }, [refreshQueueControl, refreshQueueHealth])

  // Serialize heavy background API work so thread messages / dossier are not competing
  // with queue/control/health/page on a single-worker dev API.
  useEffect(() => {
    if (data.liveFetchStatus !== 'active') return
    if (_dataLoading) return
    if (backgroundBootstrapStartedRef.current) return

    let active = true
    let idleHandle: number | null = null
    const gap = (ms: number) => new Promise<void>((resolve) => { window.setTimeout(resolve, ms) })

    const runStaggeredBootstrap = async () => {
      if (!active || backgroundBootstrapStartedRef.current) return
      backgroundBootstrapStartedRef.current = true

      await gap(10_000)
      if (!active) return

      await refreshQueueControl().catch(() => null)
      if (!active) return
      await gap(600)

      await refreshQueueHealth().catch(() => null)
      if (!active) return
      await gap(600)

      const activity = await fetchInboxActivity().catch(() => [])
      if (active) setActivityFeed(activity)
      if (!active) return
      await gap(600)

      const templates = await fetchSmsTemplates({ includeInactive: true, limit: 800 }).catch(() => [])
      if (active) setTemplateInventory(templates)
      if (!active) return
      await gap(600)

      if (selectedWorkspaceViewsRef.current.includes('queue')) {
        const nextQueue = await fetchQueueModel().catch(() => null)
        if (active && nextQueue) setQueueModel(nextQueue)
      }

      healthIntervalRef.current = window.setInterval(() => { void refreshQueueHealth() }, 30_000)
      autonomyIntervalRef.current = window.setInterval(async () => {
        const nextActivity = await fetchInboxActivity().catch(() => [])
        if (nextActivity.length) setActivityFeed(nextActivity)
        if (!selectedWorkspaceViewsRef.current.includes('queue')) return
        const nextQueue = await fetchQueueModel().catch(() => null)
        if (nextQueue) setQueueModel(nextQueue)
      }, 45_000)
    }

    const kickoff = () => { void runStaggeredBootstrap() }
    if (typeof window.requestIdleCallback === 'function') {
      idleHandle = window.requestIdleCallback(kickoff, { timeout: 18_000 })
    } else {
      kickoff()
    }

    return () => {
      active = false
      if (idleHandle !== null && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleHandle)
      }
    }
  }, [_dataLoading, data.liveFetchStatus, refreshQueueControl, refreshQueueHealth])

  useEffect(() => {
    return () => {
      if (healthIntervalRef.current !== null) window.clearInterval(healthIntervalRef.current)
      if (autonomyIntervalRef.current !== null) window.clearInterval(autonomyIntervalRef.current)
    }
  }, [])

  useEffect(() => {
    if (!selectedWorkspaceViews.includes('queue')) return
    if (queueModel) return
    let active = true
    void fetchQueueModel()
      .then((model) => { if (active) setQueueModel(model) })
      .catch(() => null)
    return () => { active = false }
  }, [queueModel, selectedWorkspaceViews])

  const handleQueueCommandModeChange = useCallback(async (mode: QueueCommandMode) => {
    if (mode === 'automatic') {
      const confirmed = await lcConfirm({
        title: 'Set Live Limited mode?',
        effects: [{ text: 'Queue work still requires explicit caps and scope before any live seller rows are created or sent.', kind: 'note' }],
        confirmLabel: 'Set Live Limited',
        nativeText: 'Set Live Limited mode? Queue work still requires explicit caps and scope before any live seller rows are created or sent.',
      })
      if (!confirmed) return
    }
    setQueueCommandMode(mode)
    const action = mode === 'paused' ? 'pause_queue_processor' : 'resume_queue_processor'
    const campaignMode = mode === 'automatic' ? 'live_limited' : mode === 'assisted' ? 'dry_run' : 'paused'
    void callBackend('/api/cockpit/queue/control', {
      method: 'POST',
      body: JSON.stringify({ action, campaign_mode: campaignMode }),
    }).then(() => refreshQueueControl())
    lcToast({
      title: 'Queue Mode Updated',
      detail: mode === 'paused' ? 'Queue processor is paused.' : mode === 'assisted' ? 'Dry-run preview mode enabled.' : 'Live Limited selected; caps and scope are still required for live work.',
      severity: mode === 'automatic' ? 'warning' : 'success',
    })
  }, [refreshQueueControl])

  const handleQueueCapsChange = useCallback((patch: Partial<QueueCommandCaps>) => {
    setQueueCommandCaps((current) => {
      const next = { ...current, ...patch }
      void updateQueueControlSettings({
        queue_run_limit: String(next.sends_per_run),
        queue_hard_cap: String(next.sends_per_run),
        queue_max_batch_size: String(next.sends_per_run),
        queue_sender_throttle: String(next.max_per_number_per_day),
        queue_market_throttle: String(next.max_per_market_per_hour),
        queue_market_cap: String(next.max_per_market_per_hour),
        queue_per_number_cap: String(next.max_per_number_per_day),
      }).then(() => refreshQueueControl())
      return next
    })
  }, [refreshQueueControl])

  const buildQueueSafetyPayload = useCallback(() => {
    const campaignMode = String(queueControlDiagnostics?.campaign_mode || (queueCommandMode === 'automatic' ? 'live_limited' : queueCommandMode === 'assisted' ? 'dry_run' : 'paused'))
    const allMarketAck = queueControlDiagnostics?.all_market_ack ?? queueControlDiagnostics?.queue_all_market_ack
    return {
      campaign_mode: campaignMode,
      hard_cap: queueControlDiagnostics?.hard_cap ?? queueControlDiagnostics?.queue_hard_cap ?? queueCommandCaps.sends_per_run,
      max_batch_size: queueControlDiagnostics?.max_batch_size ?? queueControlDiagnostics?.queue_max_batch_size ?? queueCommandCaps.sends_per_run,
      daily_cap: queueControlDiagnostics?.daily_cap ?? queueControlDiagnostics?.queue_daily_send_cap ?? queueCommandCaps.sends_per_run,
      market_cap: queueControlDiagnostics?.market_cap ?? queueControlDiagnostics?.queue_market_cap ?? queueCommandCaps.max_per_market_per_hour,
      per_number_cap: queueControlDiagnostics?.per_number_cap ?? queueControlDiagnostics?.queue_per_number_cap ?? queueCommandCaps.max_per_number_per_day,
      scan_limit: queueControlDiagnostics?.scan_limit ?? queueControlDiagnostics?.queue_scan_limit ?? 1000,
      market: (queueControlDiagnostics?.market ?? queueControlDiagnostics?.queue_market_filter ?? commandMapMarket) || undefined,
      state: queueControlDiagnostics?.state ?? queueControlDiagnostics?.queue_state_filter ?? undefined,
      all_market_ack: allMarketAck === true || String(allMarketAck || '').toLowerCase() === 'true',
    }
  }, [commandMapMarket, queueCommandCaps, queueCommandMode, queueControlDiagnostics])

  const handleRunSafeBatch = useCallback(() => (
    runQueueCommand('safe_batch', '/api/cockpit/queue/control', {
      body: { action: 'queue_limited_batch', limit: Math.max(1, Math.min(10, queueCommandCaps.sends_per_run)), caps: queueCommandCaps, ...buildQueueSafetyPayload() },
      successTitle: 'Limited Queue Batch',
      successDetail: (payload) => {
        if (!payload) return 'No response received'
        const { rows_created = 0, rows_scheduled = 0, error } = payload
        return `${rows_created} queued, ${rows_scheduled} scheduled.${error ? ` Error: ${error}` : ''}`
      },
    })
  ), [buildQueueSafetyPayload, queueCommandCaps, runQueueCommand])

  const handleRunQueueNow = useCallback(() => (
    runQueueCommand('run_now', '/api/cockpit/queue/control', {
      body: { action: 'run_small_queue_batch', limit: Math.max(1, Math.min(5, queueCommandCaps.sends_per_run)), caps: queueCommandCaps, mode: queueCommandMode, ...buildQueueSafetyPayload() },
      successTitle: 'Limited Queue Run',
      successDetail: (payload) => {
        if (!payload) return 'No response received'
        const { rows_sent = 0, block_reasons = {}, error } = payload
        const reasons = Object.entries(block_reasons)
          .filter(([_, count]) => Number(count) > 0)
          .map(([reason, count]) => `${count} ${reason}`)
          .join(', ')
        return `${rows_sent} rows sent.${reasons ? ` Blocks: ${reasons}` : ''}${error ? ` Error: ${error}` : ''}`
      },
    })
  ), [buildQueueSafetyPayload, queueCommandCaps, queueCommandMode, runQueueCommand])

  const handleQueueMoreNow = useCallback(() => (
    runQueueCommand('queue_more', '/api/cockpit/queue/control', {
      body: {
        action: 'run_dry_run_feeder',
        dry_run: true,
        candidate_source: 'v_sms_ready_contacts_expanded',
        limit: Math.max(5, Math.min(25, queueCommandCaps.sends_per_run * 2)),
        scan_limit: 1000,
        respect_contact_window: true,
        only_first_touch: true,
        mode: queueCommandMode,
      },
      successTitle: 'Dry-Run Preview Completed',
      successDetail: (payload) => {
        if (!payload) return 'No response received'
        const { eligible_count = 0, skipped_count = 0, preview = {}, block_reasons = {}, error } = payload
        const scanned = preview?.scanned_count ?? preview?.candidates_scanned ?? 0
        const reasons = Object.entries(block_reasons)
          .filter(([_, count]) => Number(count) > 0)
          .map(([reason, count]) => `${count} ${reason}`)
          .join(', ')
        return `${eligible_count} eligible, ${skipped_count} skipped, ${scanned} scanned.${reasons ? ` Blocks: ${reasons}` : ''}${error ? ` Error: ${error}` : ''}`
      },
    })
  ), [queueCommandCaps.sends_per_run, queueCommandMode, runQueueCommand])

  const handleEmergencyPause = useCallback(async () => {
    setQueueCommandMode('paused')
    await callBackend('/api/cockpit/queue/control', {
      method: 'POST',
      body: JSON.stringify({ action: 'emergency_stop' }),
    })
    lcToast({
      title: 'Emergency Pause Enabled',
      detail: 'Queue processor mode set to off and auto controls paused.',
      severity: 'warning',
    })
    await refreshQueueHealth()
    await refreshQueueControl()
  }, [refreshQueueControl, refreshQueueHealth])

  const handleReprocessPaused = useCallback((ids?: string[]) => (
    runQueueCommand(ids?.length ? `retry_routing:${ids[0]}` : 'reprocess_paused', '/api/cockpit/queue/reprocess-paused', {
      body: ids?.length ? { ids } : {},
      successTitle: ids?.length ? 'Routing Retry Completed' : 'Paused Rows Reprocessed',
      successDetail: (payload) => {
        const summary = payload?.summary ?? {}
        return `${summary.resolved ?? 0} resolved • ${summary.still_blocked ?? 0} still blocked • ${summary.skipped ?? 0} skipped.`
      },
    })
  ), [runQueueCommand])

  const handleRetryFailedQueue = useCallback(() => (
    runQueueCommand('retry_failed', '/api/cockpit/queue/retry-failed', {
      successTitle: 'Failed Sends Retried',
      successDetail: (payload) => {
        const summary = payload?.summary ?? {}
        return `${summary.resolved ?? 0} rescheduled • ${summary.blocked ?? 0} blocked • ${summary.failed ?? 0} still failed.`
      },
    })
  ), [runQueueCommand])

  const handleReconcileDelivery = useCallback(() => (
    runQueueCommand('reconcile_delivery', '/api/cockpit/queue/reconcile', {
      successTitle: 'Delivery Reconciled',
      successDetail: (payload) => `${payload?.reconciled ?? 0} delivery records reconciled.`,
    })
  ), [runQueueCommand])

  const handleCancelStaleFollowUps = useCallback(() => (
    runQueueCommand('cancel_stale_followups', '/api/cockpit/queue/cancel-stale-followups', {
      successTitle: 'Stale Follow-Ups Cancelled',
      successDetail: (payload) => `${payload?.cancelled ?? 0} stale follow-up rows cancelled.`,
    })
  ), [runQueueCommand])

  // ── ALWAYS-ON AUTOPILOT LOOP ──────────────────────────────────────────────
  const autopilotStateRef = useRef({
    mode: queueCommandMode,
    caps: queueCommandCaps,
    health: queueProcessorHealth
  })

  useEffect(() => {
    autopilotStateRef.current = { mode: queueCommandMode, caps: queueCommandCaps, health: queueProcessorHealth }
  }, [queueCommandMode, queueCommandCaps, queueProcessorHealth])

  useEffect(() => {
    if (!selectedWorkspaceViews.includes('queue')) return
    let active = true

    const runFeederSilently = async () => {
      if (!active) return
      const { mode, caps, health } = autopilotStateRef.current
      if (mode !== 'assisted' && mode !== 'automatic') return

      const targetCount = Math.max(50, caps.sends_per_run * 2)
      const currentActive = (health?.queuedCount ?? 0) + (health?.scheduledCount ?? 0)

      if (currentActive < targetCount) {
        const result = await callBackend('/api/cockpit/queue/queue-more', {
          method: 'POST',
          body: JSON.stringify({
            candidate_source: 'v_sms_ready_contacts',
            target_count: targetCount,
            scan_limit: 1000,
            respect_contact_window: true,
            only_first_touch: true,
            mode: mode,
          }),
        })
        if (result.ok || result.status === 423) void refreshQueueHealth()
      }
    }

    const runQueueSilently = async () => {
      if (!active) return
      const { mode, caps } = autopilotStateRef.current
      if (mode !== 'automatic') return

      const result = await callBackend('/api/cockpit/queue/run', {
        method: 'POST',
        body: JSON.stringify({
          caps: caps,
          mode: mode,
        }),
      })
      if (result.ok || result.status === 423) void refreshQueueHealth()
    }

    const feederInterval = window.setInterval(() => { void runFeederSilently() }, 2 * 60 * 1000)
    const runnerInterval = window.setInterval(() => { void runQueueSilently() }, 60 * 1000)

    return () => {
      active = false
      window.clearInterval(feederInterval)
      window.clearInterval(runnerInterval)
    }
  }, [refreshQueueHealth, selectedWorkspaceViews])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const tag = target?.tagName
      const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable

      if (isDeskInbox) {
        // INBOX DESKTOP 4.0: the shell owns ⌘K and "/", the ledger owns ↑/↓/Enter
        // (only while it has focus), Esc closes the room from the Inbox pane's own
        // handler, and the legacy single keys ([ ] / \ ⌥1–7 ⌘M) are retired —
        // "/" here blocked global search and "\" fired on ⌘\. Only the Inbox's
        // own overlays still close here, and only when one is open.
        if (event.key === 'Escape' && (layoutState.activeOverlay != null || schedulePanelOpen || commandOpen)) {
          setCommandOpen(false)
          setSchedulePanelOpen(false)
          setLayoutState((current) => (current.activeOverlay == null ? current : { ...current, activeOverlay: null }))
        }
        return
      }

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        openGlobalCommand()
        return
      }

      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        window.dispatchEvent(new CustomEvent('nexus:focus-search'))
        return
      }

      if (event.key === 'Escape') {
        setCommandOpen(false)
        setSchedulePanelOpen(false)
        // Same object when nothing changed: an unconditional new state here
        // re-rendered the whole workspace mid-keydown on every Escape.
        setLayoutState((current) => (current.activeOverlay == null ? current : { ...current, activeOverlay: null }))
        return
      }

      if (isTyping) return

      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        if (filtered.length === 0) return
        const currentIndex = selected ? filtered.findIndex((thread) => thread.id === selected.id) : -1
        const delta = event.key === 'ArrowDown' ? 1 : -1
        const nextIndex = currentIndex === -1
          ? 0
          : Math.max(0, Math.min(filtered.length - 1, currentIndex + delta))
        const nextThread = filtered[nextIndex]
        if (nextThread) selectThread(nextThread)
        return
      }

      if (event.altKey && /^[1-7]$/.test(event.key)) {
        event.preventDefault()
        const presetByKey: InboxSavedFilterPreset[] = ['positive_hot', 'manual_review', 'needs_reply', 'auto_replied', 'outbound_only', 'missing_context', 'suppressed']
        const preset = presetByKey[Number(event.key) - 1]
        if (preset) applySavedPreset(preset)
        return
      }

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'm') {
        event.preventDefault()
        setLayoutState((current) => {
          const next = current.mapMode === 'off' ? openMapMode(current) : closeMapMode(current)
          announceLayout(next.mapMode === 'off' ? 'Map mode closed' : 'Map mode')
          return next
        })
        return
      }

      if (event.key === '[') {
        setLayoutState((current) => {
          const next = cycleLeftPanelMode(current)
          announceLayout(layoutToastForState(next, '['))
          return next
        })
      }
      if (event.key === ']') {
        setLayoutState((current) => {
          const next = cycleRightPanelMode(current)
          announceLayout(layoutToastForState(next, ']'))
          return next
        })
      }
      if (event.key === '/') {
        event.preventDefault()
        setLayoutState((current) => {
          const next = cycleInboxMode(current)
          announceLayout(layoutToastForState(next, '/'))
          return next
        })
      }
      if (event.key === '\\') {
        if (layoutState.mapMode !== 'off') {
          // In map mode: cycle map panel size (side → half → 75% → full → side)
          setLayoutState(cycleMapMode)
        } else if (layoutState.leftPanelMode === 'full' || layoutState.inboxMode === 'full_double') {
          // In full-screen inbox: toggle double-sided inbox
          setLayoutState((current) => ({
            ...current,
            inboxMode: current.inboxMode === 'full_double' ? 'default' : 'full_double',
            leftPanelMode: current.inboxMode === 'full_double' ? 'full' : 'default',
          }))
        } else {
          // Default: toggle dossier overlay
          setActiveOverlay(layoutState.activeOverlay === 'dossier' ? null : 'dossier')
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [announceLayout, applySavedPreset, commandOpen, filtered, isDeskInbox, layoutState.activeOverlay, layoutState.inboxMode, layoutState.leftPanelMode, layoutState.mapMode, openGlobalCommand, schedulePanelOpen, selected, selectThread, setActiveOverlay])

  const handleWorkflowMutation = useCallback(async (label: string, mutation: () => Promise<any>, options?: { action?: { label: string, onClick: () => void }, skipRefresh?: boolean, skipCountRefresh?: boolean }) => {
    try {
      if (DEV) console.log(`[NexusInbox] Mutation Triggered: ${label}`, { options })
      const result = await mutation()
      if (DEV) console.log(`[NexusInbox] Mutation Result: ${label}`, result)
      
      if (result && 'ok' in result && !result.ok) {
        lcToast({ title: 'Error', detail: result.errorMessage || 'Unknown error', severity: 'critical' })
        return false
      }
      if (!options?.skipRefresh) {
        if (DEV) console.log(`[NexusInbox] Refreshing data for: ${label}`)
        await refreshInbox({ filters: currentInboxQuery })
      } else {
        if (DEV) console.log(`[NexusInbox] Skipping refresh (optimistic only) for: ${label}`)
      }
      /**
       * Counts are reconciled on EVERY successful mutation, including the
       * skipRefresh (optimistic-row) paths. Archive/restore/status/stage change
       * bucket membership, and the category chips are authoritative-server values —
       * previously they went stale until an unrelated refresh happened to fire.
       */
      if (options?.skipCountRefresh !== true) {
        void refreshInboxCounts()
      }
      lcToast({ 
        title: label, 
        detail: 'Action completed successfully', 
        severity: 'success',
        action: options?.action
      })
    } catch (err) {
      lcToast({ title: 'Error', detail: String(err), severity: 'critical' })
    }
  }, [refreshInbox, refreshInboxCounts, currentInboxQuery, DEV])

  const handleThreadAction = useCallback(async (target: string | InboxWorkflowThread, action: string) => {
    // The open conversation is often not in the loaded page (opened from search,
    // a deep link, or a lens switch): resolve it from the selection, or the
    // action silently did nothing.
    const thread = typeof target === 'string'
      ? (threads.find((t) => t.id === target) ?? (selectedRef.current?.id === target ? selectedRef.current : undefined))
      : target
    if (!thread) return

    let label = ''
    let mutation = async () => ({ ok: true, threadKey: thread.id })
    let optimisticAction: Parameters<typeof buildOptimisticThreadPatch>[0] | null = null

    if (action.startsWith('approve_queue:')) {
      const queueId = action.split(':')[1]
      label = 'Draft Approved'
      mutation = () => approveQueueItem(queueId!, thread)
      optimisticAction = 'approve_queue'
    } else if (action.startsWith('cancel_queue:')) {
      const queueId = action.split(':')[1]
      label = 'Draft Cancelled'
      mutation = () => cancelQueueItem(queueId!, thread)
      optimisticAction = 'cancel_queue'
    } else if (action.startsWith('edit_queue:')) {
      const queueId = action.split(':')[1]
      label = 'Opening Editor...'
      mutation = () => cancelQueueItem(queueId!, thread)
      optimisticAction = 'edit_queue'
      // Additional logic to focus composer could go here
    } else if (action.startsWith('set_stage:')
      || action.startsWith('set_status:')
      || action.startsWith('set_temperature:')) {
      // Manual state overrides. The patch keys below are the ones the API
      // actually accepts -- verified against /api/cockpit/inbox/thread-state
      // with dry_run, which reports `stage` -> stage_source:'manual' +
      // manual_stage_lock:true, so a manual choice is not overwritten by
      // automation. automation_status is NOT accepted by that endpoint
      // (no_allowed_patch_fields) and is therefore not offered.
      const [kind, ...rest] = action.split(':')
      const value = rest.join(':')
      const field = kind === 'set_stage' ? 'stage'
        : kind === 'set_status' ? 'status'
        : 'temperature'
      label = kind === 'set_stage' ? 'Stage Updated'
        : kind === 'set_status' ? 'Status Updated'
        : 'Temperature Updated'
      mutation = async () => {
        const res = await updateThreadState(thread.threadKey || thread.id, { [field]: value })
        return { ok: Boolean(res.ok), threadKey: thread.id }
      }
      optimisticAction = null
    } else if (action === 'refetch') {
      setMessageRefetchKey((k) => k + 1)
      void refreshInbox({ filters: currentInboxQuery, cursor: null, limit: 100 })
      // ThreadStateBar fires this after every successful status/stage/temperature
      // commit; those change bucket membership, so counts must reconcile too.
      void refreshInboxCounts()
      return
    } else if (action === 'open_map') {
      setSelectedWorkspaceViews(['command_map'])
      return
    } else if (action === 'open_property') {
      handleOpenDealIntelligence(thread.id)
      return
    } else if (action === 'open_queue') {
      setSelectedWorkspaceViews(['queue'])
      return
    } else {
      switch (action) {
        case 'archive':
          label = 'Thread Archived'
          mutation = () => archiveThread(thread)
          optimisticAction = 'archive'
          break
        case 'unarchive':
          label = 'Thread Restored'
          mutation = () => unarchiveThread(thread)
          optimisticAction = 'unarchive'
          break
        case 'star':
          label = 'Thread Starred'
          mutation = () => starThread(thread)
          optimisticAction = 'star'
          break
        case 'unstar':
          label = 'Star Removed'
          mutation = () => unstarThread(thread)
          optimisticAction = 'unstar'
          break
        case 'pin':
          label = 'Thread Pinned'
          mutation = () => pinThread(thread)
          optimisticAction = 'pin'
          break
        case 'unpin':
          label = 'Pin Removed'
          mutation = () => unpinThread(thread)
          optimisticAction = 'unpin'
          break
        case 'read':
          label = 'Marked Read'
          mutation = () => markThreadRead(thread)
          optimisticAction = 'read'
          break
        case 'unread':
          label = 'Marked Unread'
          mutation = () => markThreadUnread(thread)
          optimisticAction = 'unread'
          break
        default:
          return
      }
    }

    if (!optimisticAction) return
    const optimistic = buildOptimisticThreadPatch(optimisticAction, thread)
    setOptimisticPatches(prev => ({ ...prev, [thread.id]: { ...prev[thread.id], ...optimistic } }))
    markOptimisticPatch(String(optimisticAction), thread.id, optimistic as Record<string, unknown>)
    
    if (DEV) {
      console.log(`[NexusInboxActionNoRefresh]`, {
        action,
        thread_id: thread.id.slice(-8),
        optimistic: true,
        persisted: false,
        stoppedPropagation: true
      })
    }

    const mutationOk = await handleWorkflowMutation(label, mutation, {
      skipRefresh: true,
      action: action === 'archive'
        ? {
            label: 'Undo',
            onClick: () => {
              setOptimisticPatches(prev => ({
                ...prev,
                [thread.id]: { ...prev[thread.id], isArchived: false, inboxStatus: 'new_reply' },
              }))
              console.log(`[NexusInboxActionNoRefresh]`, {
                action: 'undo_archive',
                thread_id: thread.id.slice(-8),
                optimistic: true,
                preventedDefault: true,
                stoppedPropagation: true
              })
              void handleWorkflowMutation('Thread Restored', () => unarchiveThread(thread), { skipRefresh: true })
            },
          }
        : undefined,
    })

    // ---- optimistic list consequence -------------------------------------
    // Only after the server confirms. Bucket membership is re-derived with the
    // SAME canonical classifier the list uses (classifyInboxBucket); no bucket
    // semantics are invented here. Counts are not adjusted locally --
    // handleWorkflowMutation already reconciles them against the server.
    if (mutationOk !== false) {
      // NEVER hide the thread that is currently open. Doing so pulls its row out
      // from under the conversation pane: the composer stayed on screen but the
      // messages and the whole state bar vanished, so changing Status appeared
      // to break the thread. The list still reconciles on the next refetch, and
      // the operator sees the move when they go back -- which is the moment it
      // is useful, rather than mid-edit.
      const isOpenThread = selectedRef.current?.id === thread.id
      const VIEW_TO_BUCKET: Record<string, string> = {
        priority: 'priority',
        new_replies: 'new_replies',
        needs_review: 'needs_review',
        waiting: 'waiting',
        follow_up: 'follow_up',
        cold: 'cold',
        dead: 'dead',
        suppressed: 'suppressed',
        all_conversations: 'all_messages',
        archived: 'archived',
      }
      const activeBucket = VIEW_TO_BUCKET[String(viewFilter)] ?? 'all_messages'
      const staysVisibleEverywhere = activeBucket === 'all_messages'

      if (action === 'archive') {
        // Archived threads leave every operational bucket. They remain in All
        // Threads and appear under Archived.
        //
        // ARCHIVE IS THE EXCEPTION to the never-hide-the-open-thread rule above.
        // The operator archives the conversation they are READING, so exempting
        // the open thread meant the one case that actually happens did nothing:
        // "when we archive, they don't go away."
        //
        // The rule exists for a real bug - hiding the open row blanks the
        // conversation pane, because `selected` is resolved from the list. So
        // the fix is not to drop the rule, it is to ADVANCE first: move to the
        // next thread (or the previous one at the end of the list, or clear the
        // selection if nothing is left), and only then hide the row. The pane
        // never renders empty, and the archived thread is gone from the list.
        if (!staysVisibleEverywhere && activeBucket !== 'archived') {
          if (isOpenThread) {
            const index = filtered.findIndex((row) => row.id === thread.id)
            const nextThread = index >= 0 ? (filtered[index + 1] ?? filtered[index - 1] ?? null) : null
            if (nextThread) selectThread(nextThread)
            else clearThreadSelection('archived_last_thread')
          }
          hideThreadLocally(thread.id)
        }
      } else if (action === 'unarchive' || action === 'unread') {
        unhideThreadLocally(thread.id)
      } else {
        const patch: Record<string, unknown> = {}
        if (action === 'read') { patch.isRead = true; patch.is_read = true; patch.unreadCount = 0 }
        else if (action.startsWith('set_status:')) patch.inboxStatus = action.split(':').slice(1).join(':')
        else if (action.startsWith('set_stage:')) patch.conversationStage = action.split(':').slice(1).join(':')
        if (Object.keys(patch).length > 0 && !staysVisibleEverywhere) {
          try {
            const derived = classifyInboxBucket({ ...thread, ...patch } as InboxWorkflowThread)?.bucket
            if (derived && derived !== activeBucket && !isOpenThread) hideThreadLocally(thread.id)
          } catch { /* classification must never break the action */ }
        }
      }
    }
  }, [threads, handleWorkflowMutation, DEV, filtered, selectThread, clearThreadSelection])

  const handleStatusChange = useCallback(async (status: InboxStatus | 'sent_message') => {
    if (!selected) return
    const actualStatus: InboxStatus = status === 'sent_message' ? 'waiting' : status
    const optimistic = buildOptimisticThreadPatch({ type: 'status', status }, selected)
    setOptimisticPatches(prev => ({ ...prev, [selected.id]: { ...prev[selected.id], ...optimistic } }))
    markOptimisticPatch(`status_${status}`, selected.id, optimistic as Record<string, unknown>)
    
    if (DEV) {
      console.log(`[NexusWorkflowStatus]`, {
        action: `status_change_${status}`,
        thread_id: selected.id.slice(-8),
        optimistic: true,
        preventedDefault: true,
        stoppedPropagation: true
      })
    }

    await handleWorkflowMutation(`Status: ${actualStatus.replace(/_/g, ' ')}`, () => updateThreadStatus(selected, actualStatus), { skipRefresh: true })
  }, [selected, handleWorkflowMutation, DEV])

  const handleStageChange = useCallback(async (stage: SellerStage) => {
    if (!selected) return
    const optimistic = buildOptimisticThreadPatch({ type: 'stage', stage }, selected)
    setOptimisticPatches(prev => ({ ...prev, [selected.id]: { ...prev[selected.id], ...optimistic } }))
    markOptimisticPatch(`stage_${stage}`, selected.id, optimistic as Record<string, unknown>)

    if (DEV) {
      console.log(`[NexusWorkflowStatus]`, {
        action: `stage_change_${stage}`,
        thread_id: selected.id.slice(-8),
        optimistic: true,
        preventedDefault: true,
        stoppedPropagation: true
      })
    }

    await handleWorkflowMutation(`Stage: ${stage.replace(/_/g, ' ')}`, () => updateThreadStage(selected, stage), { skipRefresh: true })
  }, [selected, handleWorkflowMutation, DEV])

  const handleToggleStar = useCallback(() => {
    if (!selected) return
    handleThreadAction(selected, selected.isStarred ? 'unstar' : 'star')
  }, [handleThreadAction, selected])

  const handleTogglePin = useCallback(() => {
    if (!selected) return
    handleThreadAction(selected, selected.isPinned ? 'unpin' : 'pin')
  }, [handleThreadAction, selected])

  useEffect(() => {
    registerInboxProofDriveAction((action, threadId) => {
      const target = threadId
        ? (findThreadByRef(threads, threadId) ?? selectedRef.current)
        : selectedRef.current
      if (!target) return
      if (action.startsWith('stage:')) {
        void handleStageChange(action.slice(6) as SellerStage)
        return
      }
      if (action.startsWith('status:')) {
        void handleStatusChange(action.slice(7) as InboxStatus | 'sent_message')
        return
      }
      if (action === 'snooze') {
        const optimistic = buildOptimisticThreadPatch('snooze', target)
        setOptimisticPatches((prev) => ({ ...prev, [target.id]: { ...prev[target.id], ...optimistic } }))
        markOptimisticPatch('snooze', target.id, optimistic as Record<string, unknown>)
        return
      }
      if (action === 'message_pending') {
        const clientSendId = crypto.randomUUID()
        const optimisticMessage = buildOptimisticOutboundMessage(target, 'proof outbound', clientSendId)
        markOptimisticPatch('message_pending', target.id, {
          body: optimisticMessage.body,
          deliveryStatus: optimisticMessage.deliveryStatus,
        })
        setPendingMessagesByThread((current) => ({
          ...current,
          [target.id]: [...(current[target.id] ?? []), optimisticMessage],
        }))
        return
      }
      void handleThreadAction(target, action)
    })
  }, [handleStageChange, handleStatusChange, handleThreadAction, threads])

  const handleToggleArchive = useCallback(() => {
    if (!selected) return
    handleThreadAction(selected, selected.isArchived ? 'unarchive' : 'archive')
  }, [handleThreadAction, selected])


  const anchorThreadSelection = useCallback((id: string) => {
    const thread = findThreadByRef(threads, id)
    // Without a resolvable thread there is no identity to select. Anchoring on a bare id
    // used to create a phantom selection whose panels could never hydrate.
    if (!thread) return
    setActiveContext(buildContextFromThread(thread, 'pipeline'), { preserveCurrentViews: true })
    selectThread(thread)
  }, [selectThread, setActiveContext, threads])

  const handleMobileBack = useCallback(() => {
    // S0 (desktop): closing must not be undone by the context that opened it. Phone unchanged.
    if (isModernDesktop) setDismissedContext(contextIdentity(effectiveActiveContextRef.current))
    setMobileThreadOpen(false)
    clearThreadSelection('mobile_back')
    setMobileIntelOpen(false)
    setMobileSidebarOpen(false)
  }, [clearThreadSelection, isModernDesktop])

  /*
   * DESK: closing the conversation is spatial — the ledger widens back over the
   * room while the room keeps its content, then the selection clears. Under
   * reduced motion it is an immediate change.
   */
  const deskReducedMotion = useLcReducedMotion()
  const [deskRoomClosing, setDeskRoomClosing] = useState(false)
  const deskCloseTimerRef = useRef<number | null>(null)
  const cancelDeskRoomClose = useCallback(() => {
    if (deskCloseTimerRef.current === null) return
    window.clearTimeout(deskCloseTimerRef.current)
    deskCloseTimerRef.current = null
    setDeskRoomClosing(false)
  }, [])
  const closeDeskRoom = useCallback(() => {
    if (!isDeskInbox || deskReducedMotion) { handleMobileBack(); return }
    if (deskCloseTimerRef.current !== null) return
    setDeskRoomClosing(true)
    deskCloseTimerRef.current = window.setTimeout(() => {
      deskCloseTimerRef.current = null
      setDeskRoomClosing(false)
      handleMobileBack()
    }, 360)
  }, [deskReducedMotion, handleMobileBack, isDeskInbox])
  useEffect(() => () => {
    if (deskCloseTimerRef.current !== null) window.clearTimeout(deskCloseTimerRef.current)
  }, [])

  /*
   * §3 — REGISTER THE CANONICAL BACK.
   *
   * An open conversation is nested state, not a route: the path stays /inbox,
   * so the global bar's route-history fallback saw nowhere to go and kept
   * rendering the identity chip. The most-used nested view in the product had
   * no Back affordance at all in the shared header.
   *
   * The dismissal logic already existed and was already correct; it was simply
   * never published to the back stack. This is the one line that lets the
   * shared control drive it, so Back in a conversation behaves exactly as it
   * does in a comp detail rather than being a second, app-shaped idea.
   */
  useBackHandler(
    isMobile && mobileThreadOpen,
    'inbox:thread',
    'Inbox',
    handleMobileBack,
  )

  /** The one place a selection may write `is_read` -- see thread-read-policy.ts. */
  const readOnSelect = useCallback((intent: ThreadSelectIntent, threadLike: Parameters<typeof applyThreadReadOnSelect>[1]) => {
    applyThreadReadOnSelect(intent, threadLike, {
      patchRead: (writeKey) => callBackend('/api/cockpit/inbox/thread-state', {
        method: 'PATCH',
        body: JSON.stringify({ thread_key: writeKey, patch: { is_read: true } }),
      }),
      onWritten: () => { void refreshInboxCounts() },
      onUnwritable: (writeKey) => {
        // The operator opened the thread, so it will stay unread; say why.
        lcToast({
          title: 'Could not mark as read',
          detail: 'This conversation has no writable canonical phone route.',
          severity: 'warning',
        })
        if (DEV) {
          console.warn('[DealDesk] read-mark skipped — no writable thread reference', {
            reference: describeThreadReference(writeKey?.reference ?? null),
          })
        }
      },
    })
  }, [DEV, refreshInboxCounts])

  const selectThreadWithIntent = useCallback((id: string, intent: ThreadSelectIntent) => {
    setDismissedContext(null)
    setPreviewContext(null)
    const thread = findThreadByRef(threads, id)
    const threadKey = thread?.threadKey || thread?.id || id
    console.log('[THREAD_CLICK]', threadKey)
    console.log('[InboxUX] select thread', { threadKey, activeFilter: viewFilter })
    if (thread) {
      const uncachedKey = resolveMessageCacheKeyForThread(thread, id)
      const nextNonce = selectNonceRef.current + 1
      selectNonceRef.current = nextNonce
      pendingUncachedSelectRef.current = { cacheKey: uncachedKey, nonce: nextNonce }
      clearUncachedMessagesTelemetry()
      const alreadySelected = canonicalSelectionKey !== null && canonicalSelectionKey === resolveDealDeskSelectionKey(thread)
      if (alreadySelected) {
        const replay = planThreadSelect({
          thread,
          selectedKey: resolveMessageCacheKeyForThread(thread, id),
          conversationThreadId: getConversationThreadIdForThread(thread),
          messageRefetchKey: 0,
          messageCache: messageCacheRef.current,
        })
        if (replay) {
          markThreadSelectTelemetry({
            cacheHit: replay.telemetry.cacheHit,
            cacheApplyMs: replay.telemetry.cacheApplyMs,
            selectMs: replay.telemetry.cacheApplyMs,
          })
        }
      }
      setActiveContext(buildContextFromThread(thread, 'inbox'), { preserveCurrentViews: true })
      selectThread(thread)
    } else if (DEV) {
      // A row id that resolves to no thread carries no identity to select. Anchoring on
      // the bare id used to create a phantom selection that could never hydrate.
      console.warn('[DealDesk] select ignored — no thread for ref', { ref: id })
    }

    // Mark thread read -- ONLY when the operator opened the conversation
    // (thread-read-policy.ts). A Map pin, a linked property arriving in a Map
    // pane, Show on Map, a Pipeline card or a Calendar entry select the thread
    // with intent 'navigate' and never write.
    //
    // §7 -- READING IS NOT REPLYING, AND NEW REPLIES IS NOT "UNREAD".
    // in_new_replies (v_inbox_thread_state_buckets) has no is_read term: it means
    // "the seller is awaiting a reply". So a successful read refreshes the
    // read-based counts but never hides the row from New Replies.
    readOnSelect(intent, thread ?? { thread_key: threadKey, threadKey })

    if (isMobileInboxShell) {
      setMobileThreadOpen(true)
      setMobileIntelOpen(false)
    }
  }, [DEV, canonicalSelectionKey, isMobileInboxShell, readOnSelect, selectThread, setActiveContext, threads, viewFilter])

  /** The operator opened this conversation (Inbox row, Open conversation, Notification Open): a read. */
  const handleSelect = useCallback((id: string) => selectThreadWithIntent(id, 'open_conversation'), [selectThreadWithIntent])
  /** Selection from another surface (Map, Pipeline, Calendar, Queue, Entity Graph): never a read. */
  const handleSelectInView = useCallback((id: string) => selectThreadWithIntent(id, 'navigate'), [selectThreadWithIntent])

  /**
   * DEEP LINK TO ONE CONVERSATION (Map, Live Activity, Campaign replies).
   *
   * The thread is opened from the loaded page when it is there, and otherwise
   * fetched BY KEY (the live route matches thread_key) and selected directly —
   * the selection hook remembers threads outside the current list. A key that
   * resolves to nothing is reported, never substituted with another seller.
   */
  const pendingThreadBusyRef = useRef<string | null>(null)
  const openPendingThread = useCallback(async () => {
    // Only the Inbox workspace consumes it. The Map / Pipeline / Calendar
    // routes are InboxPage instances too, and the one that fired the deep link
    // is still mounted when the event goes out: it used to take the pending
    // thread, select it in itself, and unmount — the Inbox then opened on the list.
    if (routeMode !== 'workspace') return
    const pending = peekPendingInboxThread()
    if (!pending?.threadKey) return
    if (pendingThreadBusyRef.current === pending.threadKey) return
    const norm = (v: unknown) => String(v ?? '').trim().toLowerCase()
    const wanted = norm(pending.threadKey)
    const wantedProperty = norm(pending.propertyId)
    const sameThread = (t: { threadKey?: unknown; id?: unknown }) => norm(t.threadKey) === wanted || norm(t.id) === wanted
    // one phone can carry two conversations: the deep link's property picks the right one (else the thread)
    const sameProperty = (t: { propertyId?: unknown }) => Boolean(wantedProperty) && norm(t.propertyId) === wantedProperty
    const inList = threads.find((t) => sameThread(t) && sameProperty(t)) ?? threads.find(sameThread)
    if (inList) {
      clearPendingInboxThread()
      handleSelect(inList.id)
      focusWorkspaceView('sms_thread')
      if (isMobileInboxShell) { setMobileThreadOpen(true); setMobileIntelOpen(false) }
      return
    }
    pendingThreadBusyRef.current = pending.threadKey
    try {
      const res = await fetchLiveInbox({ filter: 'all', q: pending.threadKey, limit: 10, map: false, skipCounts: true })
      const fetched = (res.threads ?? []).map(toWorkflowThread)
      const hit = fetched.find((t) => sameThread(t) && sameProperty(t)) ?? fetched.find(sameThread)
      if (peekPendingInboxThread()?.threadKey !== pending.threadKey) return
      clearPendingInboxThread()
      if (!hit) {
        lcToast({ title: 'Conversation not found', detail: `No thread for ${pending.threadKey}.`, severity: 'warning' })
        return
      }
      setDismissedContext(null)
      setActiveContext(buildContextFromThread(hit, 'inbox'), { preserveCurrentViews: true })
      selectThread(hit)
      // An explicit open (Open conversation, Notification Open) -- a read, exactly like
      // the in-list branch above, which goes through handleSelect.
      readOnSelect('open_conversation', hit)
      focusWorkspaceView('sms_thread')
      if (isMobileInboxShell) { setMobileThreadOpen(true); setMobileIntelOpen(false) }
    } catch {
      /* leave it pending; the next list load retries */
    } finally {
      pendingThreadBusyRef.current = null
    }
  }, [focusWorkspaceView, handleSelect, isMobileInboxShell, readOnSelect, routeMode, selectThread, setActiveContext, threads])

  useEffect(() => {
    void openPendingThread()
    const onOpen = () => { void openPendingThread() }
    window.addEventListener(OPEN_INBOX_THREAD_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_INBOX_THREAD_EVENT, onOpen)
  }, [openPendingThread])

  /**
   * LINKED CONTEXT (desk Inbox only) — a property selected in another open app
   * opens THAT seller's conversation here. It is navigation: the loaded row is
   * selected with the 'navigate' intent and a fetched thread is selected
   * directly, so it NEVER marks the conversation read (thread-read-policy.ts).
   * Its re-selection does not re-broadcast (linked-property-bus). No
   * conversation for the property: a quiet line, nothing else changes.
   */
  const [linkedMiss, setLinkedMiss] = useState<{ subject: string | null } | null>(null)
  const linkedThreadsRef = useRef(threads)
  useEffect(() => { linkedThreadsRef.current = threads }, [threads])
  const followLinkedProperty = useCallback((loc: PropertyLocator, ctx: LinkedApplyContext) => {
    const norm = (v: unknown) => String(v ?? '').trim().toLowerCase()
    void openLinkedThread(loc, {
      findInList: ({ threadKey, propertyId }) => {
        const list = linkedThreadsRef.current
        const wanted = norm(threadKey)
        const hit = wanted
          ? list.find((t) => norm(t.threadKey) === wanted || norm(t.id) === wanted)
          : propertyId ? list.find((t) => String(t.propertyId ?? '') === propertyId) : undefined
        return hit?.id ?? null
      },
      lookupThreadKey: lookupThreadKeyForProperty,
      fetchThread: async (threadKey, signal) => {
        const res = await fetchLiveInbox({ filter: 'all', q: threadKey, limit: 10, map: false, skipCounts: true, signal })
        const wanted = norm(threadKey)
        return (res.threads ?? []).map(toWorkflowThread).find((t) => norm(t.threadKey) === wanted || norm(t.id) === wanted) ?? null
      },
      selectInList: (id) => ctx.apply(() => {
        setLinkedMiss(null)
        selectThreadWithIntent(id, 'navigate')
      }),
      selectFetched: (hit) => ctx.apply(() => {
        setDismissedContext(null)
        setLinkedMiss(null)
        setActiveContext(buildContextFromThread(hit, 'inbox'), { preserveCurrentViews: true })
        selectThread(hit)
        setMobileThreadOpen(true)
        setMobileIntelOpen(false)
      }),
    }, ctx.signal).then((outcome) => {
      if (outcome === 'missing') ctx.apply(() => setLinkedMiss({ subject: loc.address }))
    }, () => { /* a failed or cancelled lookup changes nothing */ })
  }, [selectThreadWithIntent, setActiveContext, selectThread])
  useLinkedProperty(followLinkedProperty, { enabled: isDeskInbox })

  /**
   * The linked-phone resolution below is async, so it must not read the
   * `threads` array captured when the row was pressed -- realtime and paging
   * both move it while the request is in flight.
   */
  const threadsRef = useRef<typeof threads>(threads)
  useEffect(() => { threadsRef.current = threads }, [threads])

  const handleParticipantSelect = useCallback((participant: PropertyParticipant) => {
    const phone = String(participant.canonical_e164 ?? '').trim()
    if (!phone) return
    setSelectedParticipant(participant)
    const match = threads.find((thread) => {
      const candidates = [
        thread.canonicalE164,
        thread.bestPhone,
        thread.sellerPhone,
        thread.threadKey,
        thread.id,
      ].map((value) => String(value ?? '').trim()).filter(Boolean)
      return candidates.includes(phone)
    })
    if (match) {
      setParticipantWithoutThread(null)
      handleSelect(match.id)
      return
    }

    /*
     * §4 — A LINKED PHONE OPENS THAT PHONE'S OWN CONVERSATION.
     *
     * The loaded page is 25 rows; a linked prospect's thread is very often not
     * among them, and the previous behaviour only pointed the routing context
     * at the number. Everything visible then said the new person while the
     * conversation underneath was still the old one -- which is why sending
     * had to be refused outright.
     *
     * thread-hydration resolves a conversation from canonical_e164 (+
     * property), so the real thread can be opened instead. It is a READ: it
     * creates nothing. A contact who has genuinely never been messaged comes
     * back with an empty thread_key, and that is reported as what it is rather
     * than by silently leaving the operator on somebody else's thread.
     */
    const propertyId = participant.property_id || activeContext.propertyId
    setActiveContext({
      ...activeContext,
      threadKey: phone,
      propertyId,
      sourceView: activeContext.sourceView ?? 'inbox',
    }, { preserveCurrentViews: true })

    void (async () => {
      const params = new URLSearchParams({ canonical_e164: phone })
      if (propertyId) params.set('property_id', String(propertyId))
      const result = await fetchInboxThreadHydration(params.toString()).catch(() => null)
      const payload = (result as { data?: { thread?: { thread_key?: string } } } | null)?.data
      const resolvedKey = String(payload?.thread?.thread_key ?? '').trim()

      if (!resolvedKey) {
        setParticipantWithoutThread({
          name: String(participant.display_name || phone),
          phone,
        })
        return
      }

      // Prefer a row that arrived while the request was in flight; otherwise
      // select by the canonical key the server just resolved.
      const arrived = threadsRef.current.find((row) => (
        [row.canonicalE164, row.bestPhone, row.sellerPhone, row.threadKey, row.id]
          .map((value) => String(value ?? '').trim())
          .includes(resolvedKey)
      ))

      /*
       * §5A — ONLY SELECT SOMETHING THAT EXISTS.
       *
       * This passed `resolvedKey` (a phone) to handleSelect when no loaded row
       * matched. handleSelect resolves an id against the loaded list, so the
       * call silently did nothing and the PREVIOUS conversation stayed on
       * screen beneath the new person's name -- the exact "swapped the label,
       * left the timeline" defect. If the row is not loaded, the honest answer
       * is the empty state, not somebody else's history.
       */
      if (arrived?.id) {
        setParticipantWithoutThread(null)
        handleSelect(arrived.id)
        return
      }
      setParticipantWithoutThread({
        name: String(participant.display_name || phone),
        phone,
      })
    })()
  }, [activeContext, handleSelect, setActiveContext, threads])

  const handleTryNextEligible = useCallback((participant: PropertyParticipant) => {
    handleParticipantSelect(participant)
  }, [handleParticipantSelect])

  useEffect(() => {
    const propertyId = selected?.propertyId || effectiveActiveContext.propertyId
    const selectedPhone = selected?.canonicalE164 || selected?.bestPhone || selected?.sellerPhone || selected?.threadKey
    if (!propertyId) {
      // Clear the loading flag here too. A superseded request's `.finally` intentionally
      // does not clear it (it no longer owns the flag), so if the next effect run takes
      // this early-return path nothing else would ever clear it and ActiveProspectCard
      // would spin forever.
      setPropertyParticipantsLoading(false)
      setPropertyParticipants([])
      setSelectedParticipant(null)
      setMasterOwnerHouseholdLabel(null)
      setNextEligibleContact(null)
      return
    }

    let cancelled = false
    /**
     * §C.1 named this the one selection-triggered fetch with "no cancellation token on the
     * response commit". It is now bound to the same guard as the primary hydration, keyed
     * by its own resource slot so it does not contend with the conversation fetches.
     */
    const { token: participantsToken, signal: participantsSignal } = selectionGuard.begin(
      DEAL_DESK_RESOURCES.participants,
      { selectionKey: canonicalSelectionKey ?? `property:${propertyId}`, selectionVersion },
    )
    markDealDeskGuardStats(selectionGuard.stats())
    const controller = { signal: participantsSignal }
    // Settled exactly once per request: `stillCurrent` is consulted from `.then`,
    // `.catch` and `.finally`, and settling on each would triple-count the outcome.
    let participantsSettled: boolean | null = null
    const stillCurrent = () => {
      if (cancelled) return false
      if (participantsSettled === null) {
        participantsSettled = selectionGuard.accept(participantsToken)
        markDealDeskGuardStats(selectionGuard.stats())
      }
      return participantsSettled
    }
    setPropertyParticipantsLoading(true)
    const fallbackSeed = selected ? (() => {
      const selectedRecord = selected as unknown as Record<string, unknown>
      const identityClass = String(
        selectedRecord.contact_identity_class
        || selectedRecord.contactIdentityClass
        || 'respondent',
      )
      return {
        participant_id: `${propertyId}:${selectedPhone || selected.id}`,
        property_id: propertyId,
        canonical_e164: selectedPhone || selected.canonicalE164 || selected.bestPhone || null,
        display_name: resolveThreadPrimaryName(selected) || selected.subject || null,
        relationship_to_property: identityClass,
        identity_class: identityClass,
        matching_flags: String(selectedRecord.matching_flags || selectedRecord.matchingFlags || '') || null,
        person_flags_text: String(selectedRecord.person_flags_text || selectedRecord.personFlagsText || '') || null,
        likely_owner: selectedRecord.likely_owner === true
          || selectedRecord.likelyOwner === true
          || identityClass === 'confirmed_owner'
          || identityClass === 'probable_owner',
        likely_renting: selectedRecord.likely_renter === true
          || selectedRecord.likelyRenter === true
          || identityClass === 'renter_occupant',
        ownership_status: identityClass === 'confirmed_owner'
          ? 'confirmed'
          : identityClass === 'probable_owner'
            ? 'inferred'
            : 'unconfirmed',
      } satisfies PropertyParticipant
    })() : null
    const fallbackParticipant = fallbackSeed
      ? {
          ...fallbackSeed,
          owner_match_flags: deriveOwnerMatchFlags(fallbackSeed),
        }
      : null

    // Only a REAL name from the thread may relabel the server's participant: the
    // "Unknown Contact" / formatted-phone fallbacks used to overwrite the
    // enriched display_name on the contact card (P0 2026-10-09).
    const threadProspectNameResolved = selected
      ? resolveInboxProspectNameWithSource(selected as unknown as Record<string, unknown>)
      : null
    const threadProspectName = threadProspectNameResolved
      && threadProspectNameResolved.source !== 'none'
      && threadProspectNameResolved.source !== 'phone_fallback'
      ? threadProspectNameResolved.value
      : null

    const loadParticipants = () => {
      if (cancelled) return
      void fetchPropertyParticipants(propertyId, selectedPhone || null, controller.signal)
        .then((res) => {
          // Prove the response still belongs to the current selection before committing.
          if (!stillCurrent()) return
          if (!res.ok) {
            setPropertyParticipants(fallbackParticipant ? [fallbackParticipant] : [])
            setSelectedParticipant(withThreadProspectDisplayName(fallbackParticipant, threadProspectName, selectedPhone))
            return
          }
          const payload = (res.data ?? {}) as PropertyParticipantGraph
          const participants = Array.isArray(payload.participants) && payload.participants.length > 0
            ? payload.participants
            : (fallbackParticipant ? [fallbackParticipant] : [])
          setPropertyParticipants(participants)
          setMasterOwnerHouseholdLabel(payload.master_owner_household_label || null)
          setNextEligibleContact(payload.next_eligible_contact || null)
          const current = withThreadProspectDisplayName(
            participants.find((row) => String(row.canonical_e164 ?? '').trim() === String(selectedPhone ?? '').trim())
              || payload.selected_participant
              || participants[0]
              || fallbackParticipant,
            threadProspectName,
            selectedPhone,
          )
          setSelectedParticipant(current)
        })
        .catch(() => {
          if (!stillCurrent()) return
          setPropertyParticipants(fallbackParticipant ? [fallbackParticipant] : [])
          setSelectedParticipant(withThreadProspectDisplayName(fallbackParticipant, threadProspectName, selectedPhone))
        })
        .finally(() => {
          if (stillCurrent()) setPropertyParticipantsLoading(false)
        })
    }

    loadParticipants()

    return () => {
      cancelled = true
      selectionGuard.abortResource(DEAL_DESK_RESOURCES.participants)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveActiveContext.propertyId, selectedKeyForEffect, selectionVersion, selected?.propertyId])

  const handleUniversalEntityContextChange = useCallback((next: UniversalEntityContext, options?: { pushHistory?: boolean }) => {
    publishingUniversalRef.current = true
    setUniversalEntityContext(next)
    setUniversalEntityContextSnapshot(next)
    setActiveContext(activeInboxFromUniversalContext(next, 'entity_graph'), { preserveCurrentViews: true })
    if (options?.pushHistory) syncUniversalContextToUrl(next, 'push')
  }, [setActiveContext])

  /**
   * DESK WORKSPACE: ANOTHER PANE'S SELECTION ARRIVES THROUGH THE LINKED BUS ONLY.
   *
   * The universal entity context is one process-wide store, and every InboxPage
   * host (Inbox, Map, Pipeline, Calendar panes) used to adopt every other
   * host's publish here — selecting that thread in itself, unguarded: no
   * pinning, no debounce, no latest-wins, no echo suppression. That second
   * channel made the Map host re-select the Inbox's thread (its messages load
   * paused the pin field: the blink) and keep a stale property that it later
   * re-asserted over a Pipeline click (the snap-back). In the desk workspace a
   * pane follows through useLinkedProperty; it still hears its own publishes.
   * Phones and single-app shells (no instance) are unchanged.
   */
  const { instanceId: universalHostInstance } = useAppInstance()
  const universalLinkedByBus = isModernDesktop && Boolean(universalHostInstance)
  useEffect(() => {
    return subscribeUniversalEntityContext((next) => {
      if (publishingUniversalRef.current) {
        publishingUniversalRef.current = false
        setUniversalEntityContext(next)
        return
      }
      if (universalLinkedByBus) return
      setUniversalEntityContext(next)
      if (!hasEntityAnchor(syncPayloadFromUniversal(next, 'inbox'))) return
      const active = syncPayloadFromUniversal(next, activeContext.sourceView ?? 'inbox')
      setActiveContextState((current) => ({ ...current, ...active }))
      const match = findThreadForActiveContext(threads, active)
      if (match) selectFromExternalContext(match)
    })
  }, [activeContext.sourceView, selectFromExternalContext, threads, universalLinkedByBus])

  useEffect(() => {
    const active = effectiveActiveContext
    const hasAnchor = Boolean(active.threadKey || active.propertyId || active.masterOwnerId || active.sellerId || active.opportunityId)
    if (!hasAnchor) return
    if (selected && activeContextMatchesThread(active, selected) && dealContext) return

    let cancelled = false
    const controller = new AbortController()
    const fallback = dealContextFromActiveInbox(active)
    const cacheKey = active.threadKey || active.propertyId || active.masterOwnerId || active.sellerId || ''
    const cachedDealContext = cacheKey ? dealContextCacheRef.current[cacheKey] : null
    if (cachedDealContext) {
      setDealContext(cachedDealContext)
    } else if (fallback && !dealContext) {
      setDealContext(fallback)
    }

    void (async () => {
      try {
        let hydrated: DealContext | null = cachedDealContext ?? null
        if (!hydrated && active.threadKey) {
          hydrated = await getDealContextByThread(active.threadKey, controller.signal)
        }
        if (!hydrated && active.propertyId) {
          hydrated = await getDealContextByProperty(active.propertyId, controller.signal)
        }
        if (cancelled || !hydrated) return
        if (cacheKey) dealContextCacheRef.current[cacheKey] = hydrated
        if (selected && !activeContextMatchesThread(active, selected)) return
        setDealContext((current) => {
          if (!current) return hydrated
          const merged = {
            ...hydrated,
            ...current,
            ownerName: current.ownerName || hydrated.ownerName,
            propertyAddress: current.propertyAddress || hydrated.propertyAddress,
            market: current.market || hydrated.market,
          }
          // Same object when the merge changes nothing. This effect is keyed on
          // dealContext, so a fresh-but-equal object re-ran it forever (the
          // whole Inbox re-rendering several times a second on the Map).
          const cur = current as unknown as Record<string, unknown>
          const next = merged as unknown as Record<string, unknown>
          const keys = new Set([...Object.keys(cur), ...Object.keys(next)])
          for (const k of keys) if (cur[k] !== next[k]) return merged
          return current
        })
      } catch {
        /* hydration is best-effort */
      }
    })()

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [
    dealContext,
    effectiveActiveContext.masterOwnerId,
    effectiveActiveContext.opportunityId,
    effectiveActiveContext.propertyId,
    effectiveActiveContext.sellerId,
    effectiveActiveContext.threadKey,
    selected,
  ])

  const syncOpportunityContext = useCallback((opportunity: PipelineOpportunity, mode: 'select' | 'preview') => {
    const { active, universal } = syncPayloadFromOpportunity(opportunity)
    if (mode === 'preview') {
      setPreviewContext(active)
      patchUniversalEntityContextSnapshot(universal, { silent: true })
      return
    }
    setPreviewContext(null)
    setMessagesLoading(true)
    setSelectedMessages([])
    publishingUniversalRef.current = true
    setActiveContextState((current) => ({ ...current, ...active }))
    setUniversalEntityContext(universal)
    setUniversalEntityContextSnapshot(universal)
    const match = findThreadForActiveContext(threads, active)
    if (match) selectFromExternalContext(match)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threads])

  const clearOpportunityPreview = useCallback(() => {
    setPreviewContext(null)
  }, [])

  const handleEntityGraphAction = useCallback((action: EntityGraphAction, context: UniversalEntityContext) => {
    const threadMatch = context.threadKey
      ? threads.find((thread) => dealDeskThreadMatchesRef(thread, context.threadKey))
      : threads.find((thread) =>
        (context.propertyId && thread.propertyId === context.propertyId)
        || (context.masterOwnerId && thread.ownerId === context.masterOwnerId)
        || (context.prospectId && thread.prospectId === context.prospectId),
      )

    const routed = routeEntityGraphAction(action, context, {
      onOpenThread: () => {
        if (threadMatch) handleSelect(threadMatch.id)
        else if (context.threadKey) setActiveContext({ threadKey: context.threadKey, ...activeInboxFromUniversalContext(context, 'list') }, { openThread: true })
      },
      onOpenConversationDraft: () => {
        if (threadMatch) {
          handleSelect(threadMatch.id)
          focusWorkspaceView('sms_thread')
          return
        }
        setActiveContext(activeInboxFromUniversalContext(context, 'list'), { openThread: true, focusView: 'sms_thread' })
      },
      onOpenDealIntelligence: () => {
        if (threadMatch) handleOpenDealIntelligence(threadMatch.id)
        else if (context.propertyId) setActiveContext({ propertyId: context.propertyId, ...activeInboxFromUniversalContext(context, 'list') }, { preserveCurrentViews: true })
        setSelectedWorkspaceViews(['deal_intelligence'])
      },
      onOpenSellerAutomation: () => {
        if (threadMatch) handleOpenSellerAutomation(threadMatch.id)
        else {
          openSellerAutomationStudioFromEntity({
            propertyId: context.propertyId,
            prospectId: context.prospectId,
            masterOwnerId: context.masterOwnerId,
            threadKey: context.threadKey,
            preservePath: true,
          })
          setSelectedWorkspaceViews(['workflow_studio'])
        }
      },
      onOpenMap: () => setSelectedWorkspaceViews(['command_map']),
      onOpenCompIntelligence: () => setSelectedWorkspaceViews(['comp_intelligence']),
      onOpenBuyerMatch: () => setSelectedWorkspaceViews(['buyer_match']),
    })
    if (!routed) {
      if (DEV) console.warn('[InboxPage] unhandled entity graph action', action)
    }
  }, [focusWorkspaceView, handleOpenDealIntelligence, handleOpenSellerAutomation, handleSelect, setActiveContext, threads])

  useEffect(() => {
    if (!selected) return
    // Cross-app sources own context until the inbox row matches.
    if (activeContext.sourceView && activeContext.sourceView !== 'inbox' && hasEntityAnchor(activeContext)) {
      if (!activeContextMatchesThread(activeContext, selected)) return
    }
    setUniversalEntityContext((current) => {
      const merged = mergeUniversalContexts(current, universalContextFromActiveInbox({
        ...activeContext,
        threadKey: selected.threadKey || selected.id,
        propertyId: selected.propertyId,
        sellerId: selected.ownerId,
        masterOwnerId: selected.ownerId,
        prospectId: selected.prospectId,
      }))
      patchUniversalEntityContextSnapshot(merged, { silent: true })
      return merged
    })
  }, [activeContext, selected])

  useEffect(() => {
    const handlePopState = () => {
      const parsed = parseEntityGraphDeepLink(window.location.pathname)
      if (parsed) handleUniversalEntityContextChange(parsed, { pushHistory: false })
      else handleUniversalEntityContextChange(EMPTY_UNIVERSAL_ENTITY_CONTEXT, { pushHistory: false })
    }
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [handleUniversalEntityContextChange])

  useEffect(() => {
    const handleCommandAction = (event: Event) => {
      const detail = (event as CustomEvent<Record<string, unknown>>).detail ?? {}
      const kind = String(detail.kind || '')
      const threadId = typeof detail.threadId === 'string' ? detail.threadId : null
      const view = typeof detail.view === 'string' ? detail.view as InboxWorkspaceView : null
      const sourceModeFromEvent = typeof detail.sourceMode === 'string' ? detail.sourceMode as 'all_sellers' | 'conversations' : null

      if (kind === 'focus_workspace_view' && view) {
        handleFocusWorkspaceView(view)
        return
      }
      if (kind === 'focus_buyer') {
        const buyerKey = typeof detail.buyerKey === 'string' ? detail.buyerKey : ''
        if (!buyerKey) return
        setSelectedBuyerKey(buyerKey)
        handleFocusWorkspaceView('buyer_match')
        return
      }
      if (kind === 'focus_queue_row') {
        const queueId = typeof detail.queueId === 'string' ? detail.queueId : ''
        if (!queueId) return
        const queueItem = queueModel?.items.find((item) => item.queueId === queueId || item.id === queueId) ?? null
        if (queueItem) {
          setActiveContext(buildContextFromQueueItem(queueItem, 'queue'), { preserveCurrentViews: true })
        } else {
          setActiveContext({
            queueId,
            sourceView: 'queue',
            intent: 'open_queue',
          }, {
            preserveCurrentViews: true,
            focusView: 'queue',
            addViewIfMissing: true,
          })
        }
        handleFocusWorkspaceView('queue')
        return
      }
      if (kind === 'focus_market') {
        const market = typeof detail.market === 'string' ? detail.market : ''
        if (!market) return
        setAdvancedFilters((current) => ({ ...current, market }))
        setCommandMapMarket(market)
        handleFocusWorkspaceView('command_map')
        return
      }
      if (kind === 'focus_thread' && threadId) {
        if (view) handleFocusWorkspaceView(view)
        handleSelect(threadId)
        return
      }
      if (kind === 'set_inbox_source_mode' && sourceModeFromEvent) {
        setSourceMode(sourceModeFromEvent)
        return
      }
      if (kind === 'apply_inbox_view') {
        const nextView = typeof detail.view === 'string' ? detail.view as InboxViewSelectValue : 'priority'
        setViewFilter(nextView)
        // List transition, not a selection teardown (DD-017).
        requestBucket(String(nextView))
        void refreshInbox({
          filters: {
            view: nextView,
            stage: stageFilter,
            query: searchQuery,
            advanced: advancedFilters,
          },
          cursor: null,
          limit: 100,
        })
        if (sourceModeFromEvent === 'all_sellers' || nextView === 'not_contacted') {
          setSourceMode('all_sellers')
        }
        handleFocusWorkspaceView('thread')
        return
      }
      if (kind === 'clear_inbox_filters') {
        handleResetFilters()
        return
      }
      if (kind === 'set_map_theme') {
        const theme = typeof detail.theme === 'string' ? normalizeMapVisualPresetId(detail.theme) : null
        if (!theme) return
        setCommandMapTheme(theme)
        handleFocusWorkspaceView('command_map')
        return
      }
      if (kind === 'queue_dry_run') {
        handleFocusWorkspaceView('queue')
        return
      }
      if (import.meta.env.DEV) {
        console.warn('[InboxPage GlobalCommand] No local handler for action', detail)
      }
    }

    window.addEventListener(GLOBAL_COMMAND_ACTION_EVENT, handleCommandAction as EventListener)
    return () => window.removeEventListener(GLOBAL_COMMAND_ACTION_EVENT, handleCommandAction as EventListener)
  }, [advancedFilters, handleFocusWorkspaceView, handleResetFilters, handleSelect, queueModel?.items, refreshInbox, requestBucket, searchQuery, setActiveContext, setSourceMode, stageFilter])

  const handleMapSellerContext = useCallback((context: {
    propertyId?: string
    masterOwnerId?: string
    sourceView: 'map'
    intent: 'open_seller' | 'open_queue'
  }) => {
    const propertyId = context.propertyId
    const masterOwnerId = context.masterOwnerId
    setActiveContext({
      propertyId,
      masterOwnerId,
      sellerId: masterOwnerId,
      entityType: propertyId ? 'property' : masterOwnerId ? 'master_owner' : null,
      entityId: propertyId || masterOwnerId || null,
      sourceView: context.sourceView,
      intent: context.intent,
    }, {
      preserveCurrentViews: true,
      focusView: context.intent === 'open_queue' ? 'queue' : undefined,
      addViewIfMissing: context.intent === 'open_queue',
    })
  }, [setActiveContext])

  /** Set below, once the send path exists: resend one failed message of this conversation. */
  const retrySendRef = useRef<(threadId: string, messageId: string) => Promise<void>>(async () => undefined)
  const handleOperatorAction = useCallback(async (id: string, action: string, payload?: Record<string, unknown>) => {
    const thread = threads.find((t) => t.id === id) ?? (selectedRef.current?.id === id ? selectedRef.current : undefined)
    if (!thread) return

    if (DEV) console.log(`[OperatorAction] ${action} on ${id.slice(-8)}`)

    if (action.startsWith('cancel_queue:') || action.startsWith('edit_queue:') || action.startsWith('approve_queue:')) {
      await handleThreadAction(thread, action)
      if (action.startsWith('edit_queue:')) {
        const text = String(payload?.text ?? '').trim()
        if (text) setDraftText(text)
        setScheduledTemplatePayload({ text, template: null })
        setSchedulePanelOpen(true)
      }
      return
    }

    switch (action) {
      case 'refetch':
        setMessageRefetchKey((k) => k + 1)
        break
      case 'auto_reply':
        await handleWorkflowMutation('Auto-Reply: Queueing...', () => executeAutoReply(thread, null, { dryRun: autonomyControls.dryRun }), { skipRefresh: false })
        break
      case 'mark_hot':
// ... rest of switch
        await handleWorkflowMutation('Lead: HOT', () => markThreadHot(thread), { skipRefresh: true })
        break
      case 'snooze': {
        const optimistic = buildOptimisticThreadPatch('snooze', thread)
        setOptimisticPatches((prev) => ({ ...prev, [thread.id]: { ...prev[thread.id], ...optimistic } }))
        markOptimisticPatch('snooze', thread.id, optimistic as Record<string, unknown>)
        await handleWorkflowMutation('Thread: Snoozed', () => snoozeThread(thread), { skipRefresh: true })
        break
      }
        break
      case 'pause_automation':
        await handleWorkflowMutation('Automation: Paused', () => pauseAutomation(thread), { skipRefresh: true })
        break
      case 'resume_automation':
        await handleWorkflowMutation('Automation: Resumed', () => resumeAutomation(thread), { skipRefresh: true })
        break
      case 'suppress':
        await handleWorkflowMutation('Thread: Suppressed (DNC)', () => suppressThread(thread), { skipRefresh: true })
        break
      case 'retry_send':
        await retrySendRef.current(thread.id, String(payload?.messageId ?? ''))
        break
      case 'archive':
        await handleThreadAction(thread, 'archive')
        break
      case 'unarchive':
        await handleThreadAction(thread, 'unarchive')
        break
      case 'star':
        await handleThreadAction(thread, 'star')
        break
      case 'unstar':
        await handleThreadAction(thread, 'unstar')
        break
      case 'pin':
        await handleThreadAction(thread, 'pin')
        break
      case 'unpin':
        await handleThreadAction(thread, 'unpin')
        break
      case 'read':
        await handleThreadAction(thread, 'read')
        break
      case 'unread':
        await handleThreadAction(thread, 'unread')
        break
      case 'open_dossier':
        handleOpenDealIntelligence(thread.id)
        break
      case 'add_note':
        handleOpenDealIntelligence(thread.id)
        break
      case 'mark_reviewed':
        await handleThreadAction(thread, 'read')
        break
      case 'open_property':
        handleOpenDealIntelligence(thread.id)
        break
      case 'ai_assist':
        setActiveOverlay('ai')
        break
      default:
        console.warn('[OperatorAction] Unknown action', action)
    }
  }, [DEV, handleOpenDealIntelligence, handleThreadAction, handleWorkflowMutation, setActiveOverlay, setDraftText, threads])

  /* ── INBOX DESKTOP 4.0 — the ledger, the room, and what they publish ───── */

  /** The conversation room is open (desk only): a thread was explicitly opened. */
  const deskRoomOpen = isDeskInbox && mobileThreadOpen && Boolean(selected)
  /* MULTI-INBOX (desk only): 1 pane by default; Inbox 1 is this desk, Inboxes 2-4 are pane instances. */
  const { instanceId: inboxInstanceId } = useAppInstance()
  const [multiInbox, updateMultiInbox] = useMultiInboxState(inboxInstanceId)
  const multiActive = isDeskInbox && multiInbox.count > 1
  const deskLens = resolveDeskLens(viewFilter, hasActiveAdvancedFilters(advancedFilters) || stageFilter !== 'all_stages')

  /** Open a row with the same side effects as a click: locator, read mark, the room. */
  const handleDeskOpen = useCallback((threadId: string) => {
    cancelDeskRoomClose()
    const thread = findThreadByRef(threads, threadId)
    if (thread) clearRowArrival(thread.threadKey || thread.id)
    handleSelect(threadId)
  }, [cancelDeskRoomClose, handleSelect, threads])

  const handleDeskSnooze = useCallback((threadId: string) => { void handleOperatorAction(threadId, 'snooze') }, [handleOperatorAction])
  const handleDeskMarkRead = useCallback((threadId: string) => { void handleThreadAction(threadId, 'read') }, [handleThreadAction])
  /** [8.3] a bulk archive / undo moved threads: the counts and the page re-read the server's buckets. */
  const handleDeskBulkChanged = useCallback(() => {
    void refreshInboxCounts()
    handleRetryInboxLoad()
    // Multi-Inbox: an archive in Inbox 1 leaves every pane whose query excludes it
    if (multiActive) getPaneQueryCache().invalidateSoon('primary_bulk')
  }, [handleRetryInboxLoad, multiActive, refreshInboxCounts])

  /** Context menu / hover: open another app on THIS seller's property, beside the Inbox. */
  const handleDeskOpenBeside = useCallback((thread: InboxWorkflowThread, app: BesideApp) => {
    const row = thread as unknown as Record<string, unknown>
    const propertyId = String(thread.propertyId ?? row.property_id ?? '').trim() || null
    const threadKey = String(thread.threadKey ?? row.thread_key ?? '').trim() || null
    if (!propertyId && !threadKey) return
    // Linked panes follow the property locator; the Inbox selection is left alone.
    setPropertyLocator({
      propertyId,
      threadKey,
      masterOwnerId: thread.ownerId ?? null,
      prospectId: thread.prospectId ?? null,
      opportunityId: null,
      address: resolveThreadAddressLine(thread) || null,
    })
    const path = app === 'deal-intelligence'
      ? (propertyId ? `/deal-intelligence?property_id=${encodeURIComponent(propertyId)}` : `/deal-intelligence?thread_key=${encodeURIComponent(threadKey ?? '')}`)
      : app === 'map'
        ? '/map'
        : propertyId ? `/entity-graph/property/${encodeURIComponent(propertyId)}` : null
    if (path) openApp(path, 'beside')
  }, [])

  /**
   * A lens is the canonical bucket predicate — rows and count from the same
   * SQL. Choosing one leaves the filtered lens (filters never borrow a bucket's
   * name or count).
   */
  const handleDeskLens = useCallback((lens: DeskLens) => {
    const view = lensDef(lens).view
    const cleared = hasActiveAdvancedFilters(advancedFilters) ? clearAllAdvancedFilters() : advancedFilters
    if (cleared !== advancedFilters) setAdvancedFilters(cleared)
    setStageFilter('all_stages')
    setViewFilter(view)
    try { window.sessionStorage.setItem('nx.inbox.desk-lens', lens) } catch { /* private mode */ }
    // Scheduled is send_queue (its own panel), not a thread list.
    if (lens === 'scheduled') return
    requestBucket(String(view))
    void refreshInbox({
      filters: { view, stage: 'all_stages', query: '', advanced: serializeInboxFiltersForServer(cleared, { stage: 'all_stages', view }) },
      cursor: null,
      limit: 30,
      _force: true,
      _timeoutMode: 'manual_bucket_switch',
      _refreshReason: 'desk_lens',
    })
  }, [advancedFilters, refreshInbox, requestBucket])

  // The desk opens on a triage lens (the operator's last one this session, else Priority).
  const deskBootRef = useRef(false)
  useEffect(() => {
    if (!isDeskInbox || deskBootRef.current) return
    if (viewFilter !== 'all_messages' || hasActiveAdvancedFilters(advancedFilters)) { deskBootRef.current = true; return }
    const timer = window.setTimeout(() => {
      deskBootRef.current = true
      let stored: string | null = null
      try { stored = window.sessionStorage.getItem('nx.inbox.desk-lens') } catch { /* private mode */ }
      const lens = stored && stored !== 'filtered' ? resolveDeskLens(stored) : 'priority'
      handleDeskLens(lens === 'filtered' ? 'priority' : lens)
    }, 0)
    return () => window.clearTimeout(timer)
  }, [advancedFilters, handleDeskLens, isDeskInbox, viewFilter])

  /* the automation's queued reply: read the one row the seller's message names */
  const deskPendingQueueId = useMemo(() => {
    if (!isDeskInbox || !selectedKeyForEffect) return null
    let latest: ThreadMessage | null = null
    let latestMs = Number.NEGATIVE_INFINITY
    for (const message of displayedMessages) {
      if (message.direction !== 'inbound') continue
      const ms = Date.parse(message.createdAt || message.timelineAt || '')
      if (Number.isFinite(ms) && ms >= latestMs) { latest = message; latestMs = ms }
    }
    const queueId = latest ? readReplyMarker(latest).queueId : null
    if (!queueId) return null
    if (displayedMessages.some((message) => message.developerMeta?.queue_id === queueId)) return null
    if (deskQueue.key === selectedKeyForEffect && deskQueue.statuses[queueId]) return null
    return queueId
  }, [deskQueue, displayedMessages, isDeskInbox, selectedKeyForEffect])

  useEffect(() => {
    if (!deskPendingQueueId || !selectedKeyForEffect || !hasSupabaseEnv) return
    let cancelled = false
    const key = selectedKeyForEffect
    void getSupabaseClient()
      .from('send_queue')
      .select(QUEUE_COLUMNS)
      .eq('id', deskPendingQueueId)
      .maybeSingle()
      .then(({ data: row }) => {
        if (cancelled || !row) return
        upsertDeskQueueRow(key, row as Record<string, unknown>)
      })
    return () => { cancelled = true }
  }, [deskPendingQueueId, selectedKeyForEffect, upsertDeskQueueRow])

  const deskQueueItems = deskQueue.key === selectedKeyForEffect ? deskQueue.items : EMPTY_DESK_MESSAGES
  const deskQueueStatuses = deskQueue.key === selectedKeyForEffect ? deskQueue.statuses : EMPTY_DESK_STATUSES
  const deskMessages = useMemo(
    () => (isDeskInbox ? mergeQueueBubbles(displayedMessagesWithTranslation, deskQueueItems) : displayedMessagesWithTranslation),
    [deskQueueItems, displayedMessagesWithTranslation, isDeskInbox],
  )
  const deskQueueStatus = useCallback((queueId: string) => deskQueueStatuses[queueId] ?? null, [deskQueueStatuses])

  /* the Command Deck names what this pane is looking at */
  const deskSubject = useMemo(() => {
    if (!deskRoomOpen || !selected) return null
    const title = resolveThreadPrimaryName(selected) || String(selected.canonicalE164 || selected.threadKey || '').trim()
    if (!title) return null
    const street = splitAddress(resolveThreadAddressLine(selected)).street
    const stage = resolveInboxStageBadge(selected as unknown as Record<string, unknown>)
    return { title, subtitle: [street, stage?.short].filter(Boolean).join(' · ') || null }
  }, [deskRoomOpen, selected])
  useDeckSubject(deskSubject)

  /** Esc (desk): blur a field first, then close the room — only when focus is in this pane and nothing is open over it. */
  const deskRootRef = useRef<HTMLDivElement | null>(null)
  const handleDeskKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented || !deskRoomOpen) return
    if (layoutState.activeOverlay != null || schedulePanelOpen || commandOpen || debugModalOpen) return
    const root = deskRootRef.current
    const target = event.target as HTMLElement | null
    // a portaled menu / popover owns its Esc; so does an inline menu that is open
    if (!root || !target || !root.contains(target)) return
    if (root.querySelector('.is-desk-room [aria-expanded="true"]')) return
    event.preventDefault()
    const tag = target.tagName
    if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT' || target.isContentEditable) {
      target.blur()
      root.querySelector<HTMLElement>('.nx-workspace-pane.is-desk-room')?.focus({ preventScroll: true })
      return
    }
    closeDeskRoom()
    window.setTimeout(() => root.querySelector<HTMLElement>('.ixl-list')?.focus({ preventScroll: true }), 400)
  }, [closeDeskRoom, commandOpen, debugModalOpen, deskRoomOpen, layoutState.activeOverlay, schedulePanelOpen])


  const handleSend = useCallback(async (text: string, template?: SmsTemplate | null, options?: { fromFailedBubble?: boolean }) => {
    if (!selected || !text.trim() || isSending || sendInFlightRef.current) return
    // The composer's own draft is not what a bubble's Retry sends: leave it alone.
    const ownsDraft = options?.fromFailedBubble !== true
    const draftKey = draftThreadKeyRef.current
    if (selectedSuppressed) {
      lcToast({
        title: 'Suppressed Thread',
        detail: 'No message needed — suppression logged.',
        severity: 'warning',
      })
      return
    }

    /*
     * §28 -- NEVER SEND TO THE PERSON WHO IS NO LONGER SELECTED.
     *
     * handleParticipantSelect switches the conversation when a loaded thread
     * matches the chosen person's phone. When none does -- a linked prospect
     * who has never been messaged -- it points the routing context at them but
     * `selected` necessarily stays on the PREVIOUS thread, because a phone
     * number is not a thread and fabricating one would corrupt the canonical
     * identity model.
     *
     * Everything the operator can see then says the new person: the Active
     * Prospect card, the rank, the phone, and (since §22) the template they
     * just inserted. The send would have gone to the old one. Refusing is the
     * only honest option -- a misdirected SMS to a real seller cannot be
     * unsent, and §28 is explicit that switching prospect must not carry stale
     * identity.
     */
    const activeParticipantPhone = String(selectedParticipant?.canonical_e164 ?? '').trim()
    const selectedThreadPhone = String(selected.canonicalE164 ?? selected.phoneNumber ?? '').trim()
    if (activeParticipantPhone && selectedThreadPhone && activeParticipantPhone !== selectedThreadPhone) {
      lcToast({
        title: 'No conversation with this contact yet',
        detail: `${selectedParticipant?.display_name || 'This contact'} has no thread on this property, so this message would go to the previous contact. Start from their own thread instead.`,
        severity: 'warning',
      })
      return
    }

    const clientSendId = crypto.randomUUID()
    const optimisticMessage = buildOptimisticOutboundMessage(selected, text, clientSendId, template)
    markOptimisticPatch('message_pending', selected.id, { body: optimisticMessage.body, deliveryStatus: optimisticMessage.deliveryStatus })

    optimisticMessageMapRef.current.set(clientSendId, optimisticMessage.id)
    inFlightSendMapRef.current.add(clientSendId)
    console.log('[MessageLifecycle] optimistic created', { clientSendId, threadId: selected.id, body: text.trim().slice(0, 40) })

    setPendingMessagesByThread((current) => ({
      ...current,
      [selected.id]: [...(current[selected.id] ?? []), optimisticMessage],
    }))

    sendInFlightRef.current = true
    setIsSending(true)
    try {
      // The one composer send path (composer-send.ts) — the same function every Inbox pane uses.
      const result = await sendComposerMessage({ thread: selected, text, template: template ?? null, threadContext, clientSendId })

      if (!result.ok && result.stoppedByLeadCommand === true) {
        // Our own refusal: nothing was sent, so it is not a second failed text
        // in the conversation. The toast says who stopped it; the words go
        // back to the composer.
        setPendingMessagesByThread((current) => ({
          ...current,
          [selected.id]: (current[selected.id] ?? []).filter((pending) => pending.id !== optimisticMessage.id),
        }))
        if (ownsDraft && draftThreadKeyRef.current === draftKey) {
          // The composer emptied itself on submit; it refills only on a change.
          setDraftText('')
          window.setTimeout(() => {
            if (draftThreadKeyRef.current === draftKey) setDraftText(text)
            else draftStoreRef.current.write(draftKey, text)
          }, 0)
        } else if (ownsDraft) {
          // Another conversation is open now: these words belong to this one.
          draftStoreRef.current.write(draftKey, text)
        }
        return
      }

      if (!result.ok) {
        // An unknown outcome is not a failure: no error text (which would paint
        // the bubble "Failed" with a Retry button) until the server says so.
        const outcomeUnknown = result.outcomeUnknown === true
        setPendingMessagesByThread((current) => ({
          ...current,
          [selected.id]: dedupeMessages((current[selected.id] ?? []).map((pending) => (
            pending.id !== optimisticMessage.id
              ? pending
              : {
                  ...pending,
                  deliveryStatus: outcomeUnknown ? 'unconfirmed' : 'failed',
                  rawStatus: outcomeUnknown ? 'unconfirmed' : 'failed',
                  error: outcomeUnknown ? null : result.errorMessage,
                  metadata: { ...(pending.metadata ?? {}), client_send_id: clientSendId },
                  developerMeta: {
                    ...(pending.developerMeta ?? {}),
                    client_send_id: clientSendId,
                    ...(result.queueId ? { queue_id: result.queueId } : {}),
                    ...(result.providerMessageSid ? { provider_message_sid: result.providerMessageSid } : {}),
                    ...(result.messageEventId ? { message_event_id: result.messageEventId } : {}),
                  },
                }
          ))),
        }))
      } else {
        console.log('[MessageLifecycle] send merged', { clientSendId, queueId: result.queueId, status: result.deliveryStatus })

        // Optimistically update the thread so it clears from the unread queue instantly
        setOptimisticPatches((prev) => ({
          ...prev,
          [selected.id]: {
            ...prev[selected.id],
            isRead: true,
            unread: false,
            unreadCount: 0,
            status: 'replied',
            inboxStatus: 'waiting',
            latestMessageBody: text.trim(),
            latestMessageAt: optimisticMessage.createdAt,
            latestDirection: 'outbound',
            inboxCategory: 'follow_up'
          }
        }))

        setPendingMessagesByThread((current) => ({
          ...current,
          [selected.id]: dedupeMessages((current[selected.id] ?? []).map((pending) => (
            pending.id !== optimisticMessage.id
              ? pending
              : {
                  ...pending,
                  deliveryStatus: result.deliveryStatus || 'sent',
                  rawStatus: result.deliveryStatus || 'sent',
                  metadata: { ...(pending.metadata ?? {}), client_send_id: clientSendId },
                  developerMeta: {
                    ...(pending.developerMeta ?? {}),
                    client_send_id: clientSendId,
                    queue_id: result.queueId ?? '',
                    provider_message_sid: result.providerMessageSid ?? '',
                    ...(result.messageEventId ? { message_event_id: result.messageEventId } : {}),
                  },
                }
          ))),
        }))

        void refreshInbox({
          filters: currentInboxQuery,
          cursor: null,
          limit: 100,
          _force: true,
          _timeoutMode: 'manual_bucket_switch',
          _refreshReason: 'send_success',
        })
      }

      if (ownsDraft) setDraftText('')
    } finally {
      inFlightSendMapRef.current.delete(clientSendId)
      sendInFlightRef.current = false
      setIsSending(false)
    }
  }, [currentInboxQuery, isSending, refreshInbox, selected, selectedSuppressed, setDraftText, threadContext])

  useEffect(() => {
    retrySendRef.current = async (threadId, messageId) => {
      const outcome = selected?.id === threadId
        ? await retryFailedMessage({
            messages: deskMessages,
            messageId,
            inFlight: sendInFlightRef,
            send: (text) => handleSend(text, null, { fromFailedBubble: true }),
          })
        : 'not_found'
      if (outcome === 'not_found') {
        lcToast({ title: 'Nothing Was Sent', detail: 'That failed text is no longer in this conversation.', severity: 'warning' })
      }
    }
  }, [deskMessages, handleSend, selected?.id])

  const handleSendTemplate = useCallback(async (payload: TemplateActionPayload) => {
    await handleSend(payload.text, payload.template)
  }, [handleSend])

  const handleQueueTemplate = useCallback(async (payload: TemplateActionPayload) => {
    if (!selected || !payload.text.trim()) return
    const queued = await queueComposerTemplate({ thread: selected, text: payload.text, template: payload.template, threadContext })
    if (queued) {
      setDraftText('')
    }
  }, [selected, setDraftText, threadContext])


  const handleSelectCalendarEvent = useCallback((event: import('../../lib/data/calendarData').CalendarEvent) => {
    if (event.threadId) {
      const match = findThreadByRef(threads, event.threadId)
      if (match) {
        handleSelectInView(match.id)
        return
      }
    }
    setActiveContext(buildContextFromCalendarEvent(event), { preserveCurrentViews: true })
  }, [handleSelectInView, setActiveContext, threads])

  const handleActivityNavigation = useCallback((event: import('../../views/map/commandMapLiveActivity').CommandMapActivityEvent) => {
    const openThread = event.targetView === 'thread' || event.type === 'new_reply' || event.type === 'positive_reply'
    const focusView: InboxWorkspaceView =
      event.targetView === 'queue'
        ? 'queue'
        : event.targetView === 'calendar'
        ? 'calendar'
        : event.targetView === 'deal'
        ? 'deal_intelligence'
        : openThread
        ? 'sms_thread'
        : 'command_map'

    setActiveContext(buildContextFromActivityEvent(event), {
      focusView,
      openThread,
      focusMap: true,
      centerMap: true,
      openSellerCard: true,
    })
  }, [setActiveContext])

  const handleScheduleTemplate = useCallback((payload: TemplateActionPayload) => {
    setScheduledTemplatePayload(payload)
    setDraftText(payload.text)
    setSchedulePanelOpen(true)
  }, [setDraftText])

  const insertAiSuggestion = useCallback((suggestionText: string) => {
    setDraftText(suggestionText)
  }, [setDraftText])

  const updateAutonomyControl = useCallback(async (
    patch: Partial<AutonomyControlState>,
    title: string,
    detail: string,
  ) => {
    setAutonomyControls((current) => ({ ...current, ...patch }))
    lcToast({ title, detail, severity: patch.autonomousMode === 'emergency_stop' ? 'critical' : 'success' })
    await logInboxActivity({
      event_type: 'ai_copilot_interaction',
      thread_key: selected?.threadKey || '__system__',
      actor: 'operator',
      title,
      description: detail,
      metadata: { autonomy_patch: patch },
      undo_payload: null,
    })
  }, [selected?.threadKey])

  const commandPaletteCommands = useMemo<InboxCmd[]>(() => {
    const commands: InboxCmd[] = [
      {
        id: 'focus-search',
        label: 'Focus Search',
        category: 'Navigation',
        shortcut: 'Cmd+Shift+F',
        keywords: ['find', 'search', 'seller', 'address'],
        action: () => window.dispatchEvent(new CustomEvent('nexus:focus-search')),
      },
      {
        id: 'open-ai',
        label: 'Open AI Assist',
        category: 'AI',
        shortcut: 'Cmd+K',
        keywords: ['copilot', 'assistant', 'draft'],
        action: () => setActiveOverlay('ai'),
      },
      {
        id: 'autonomy-emergency-stop',
        label: autonomyControls.autonomousMode === 'emergency_stop' ? 'Resume Autonomous Engine' : 'Emergency Stop Automation',
        category: 'AI',
        keywords: ['pause', 'emergency', 'automation', 'governance'],
        action: () => {
          void updateAutonomyControl(
            { autonomousMode: autonomyControls.autonomousMode === 'emergency_stop' ? 'approval_required' : 'emergency_stop' },
            autonomyControls.autonomousMode === 'emergency_stop' ? 'Autonomous Engine Resumed' : 'Emergency Stop Engaged',
            autonomyControls.autonomousMode === 'emergency_stop'
              ? 'System moved back into approval-required mode.'
              : 'All autonomous execution should be treated as halted until reviewed.',
          )
        },
      },
      {
        id: 'autonomy-approval-mode',
        label: autonomyControls.autonomousMode === 'approval_required' ? 'Enable Full Autonomy Mode' : 'Require Approval For Autonomy',
        category: 'AI',
        keywords: ['approval', 'human review', 'governance'],
        action: () => {
          void updateAutonomyControl(
            { autonomousMode: autonomyControls.autonomousMode === 'approval_required' ? 'active' : 'approval_required' },
            autonomyControls.autonomousMode === 'approval_required' ? 'Full Autonomy Enabled' : 'Approval Mode Enabled',
            autonomyControls.autonomousMode === 'approval_required'
              ? 'Autonomous execution restored for eligible threads.'
              : 'Negotiation and sensitive automations now require operator approval.',
          )
        },
      },
      {
        id: 'open-map',
        label: 'Open Map',
        category: 'Map',
        shortcut: 'Cmd+M',
        keywords: ['map', 'pin', 'property'],
        action: () => setLayoutState(openMapMode),
      },
      {
        id: 'open-dossier',
        label: 'Open Dossier Overlay',
        category: 'Layout',
        keywords: ['briefing', 'dossier', 'intel'],
        requiresThread: true,
        action: () => setActiveOverlay('dossier'),
      },
      {
        id: 'activity-feed',
        label: 'Open Activity Feed',
        category: 'Navigation',
        keywords: ['activity', 'timeline', 'audit'],
        action: () => setActiveOverlay('activity'),
      },
      {
        id: 'queue-hot-leads',
        label: 'Jump To Hot Leads',
        category: 'Filters',
        shortcut: 'Alt+1',
        keywords: ['hot', 'priority', 'leads'],
        action: () => applySavedPreset('positive_hot'),
      },
      {
        id: 'queue-needs-review',
        label: 'Jump To Needs Review',
        category: 'Filters',
        shortcut: 'Alt+2',
        keywords: ['review', 'manual', 'operator'],
        action: () => applySavedPreset('manual_review'),
      },
      {
        id: 'queue-new-inbound',
        label: 'Jump To New Inbound',
        category: 'Filters',
        shortcut: 'Alt+3',
        keywords: ['inbound', 'reply', 'new'],
        action: () => applySavedPreset('needs_reply'),
      },
    ]

    if (selected && commandIntel) {
      const firstSuggestion = commandIntel.suggestions[0]
      if (firstSuggestion) {
        commands.push({
          id: 'insert-ai-reply',
          label: `Insert ${firstSuggestion.label}`,
          category: 'Reply',
          requiresThread: true,
          keywords: ['reply', 'draft', 'suggested'],
          action: () => insertAiSuggestion(firstSuggestion.text),
        })
      }

      commands.push(
        {
          id: 'set-needs-review',
          label: 'Route Thread To Needs Review',
          category: 'Status',
          requiresThread: true,
          keywords: ['review', 'manual', 'escalate'],
          action: () => void handleStatusChange('needs_review'),
        },
        {
          id: 'set-queued',
          label: 'Mark Thread Queued',
          category: 'Status',
          requiresThread: true,
          keywords: ['queue', 'automation', 'follow-up'],
          action: () => void handleStatusChange('queued'),
        },
        {
          id: 'advance-stage',
          label: 'Advance Seller Stage',
          category: 'Seller',
          requiresThread: true,
          keywords: ['advance', 'stage', 'workflow'],
          action: () => {
            const stageOrder: SellerStage[] = [
              'ownership_check',
              'interest_probe',
              'seller_response',
              'price_discovery',
              'condition_details',
              'offer_reveal',
              'negotiation',
              'contract_path',
              'dead_suppressed',
            ]
            const currentIndex = stageOrder.indexOf(selected.conversationStage)
            const nextStage = stageOrder[Math.min(stageOrder.length - 1, Math.max(0, currentIndex + 1))]
            void handleStageChange(nextStage)
          },
        },
        {
          id: 'schedule-followup',
          label: 'Schedule Follow-Up',
          category: 'Schedule',
          requiresThread: true,
          keywords: ['schedule', 'follow up', 'later'],
          action: () => setSchedulePanelOpen(true),
        },
        {
          id: 'route-to-automation',
          label: 'Route Thread To Automation',
          category: 'AI',
          requiresThread: true,
          keywords: ['automation', 'route', 'eligible'],
          action: () => void handleStatusChange('queued'),
        },
        {
          id: 'route-to-manual-review',
          label: 'Escalate Thread To Manual Review',
          category: 'AI',
          requiresThread: true,
          keywords: ['manual', 'review', 'escalate'],
          action: () => void handleStatusChange('needs_review'),
        },
        {
          id: 'star-thread',
          label: selected.isStarred ? 'Remove Star' : 'Star Thread',
          category: 'Seller',
          requiresThread: true,
          keywords: ['star', 'priority', 'bookmark'],
          action: () => handleToggleStar(),
        },
      )
    }

    return commands
  }, [
    applySavedPreset,
    autonomyControls.autonomousMode,
    commandIntel,
    handleStageChange,
    handleStatusChange,
    handleToggleStar,
    insertAiSuggestion,
    selected,
    setActiveOverlay,
    updateAutonomyControl,
  ])

  // Full-page loading guard removed: bucket switches must never flash a blank page.
  // InboxSidebar shows an empty list while the fetch is in flight; that is intentional.

  const { inboxMode, mapMode, activeOverlay } = layoutState
  const layoutClasses = getLayoutClassNames(layoutState)
  const mapOpen = mapMode !== 'off'
  const dossierOpen = activeOverlay === 'dossier'
  const aiOpen = activeOverlay === 'ai'
  const keysOpen = activeOverlay === 'keys'

  const renderViews: InboxWorkspaceView[] = selectedWorkspaceViews
  // The desk is one app with two spatial states; workspace presets do not apply to it.
  const workspaceBlocked = !isDeskInbox && selectedWorkspacePreset.status !== 'ready'

  const isMultiView = renderViews.length > 1
  const useFullscreenShell = !workspaceBlocked && !isMultiView && !isDeskInbox
  const useMobileInboxFlow = isMobile && !useFullscreenShell

  /** Mount only the active mobile pane — hidden CSS panes were crashing mobile browsers. */
  const mobilePaneViews = useMemo((): InboxWorkspaceView[] | null => {
    if (!useMobileInboxFlow) return null
    // INBOX DESKTOP 4.0: triage is the whole pane; an opened conversation splits it.
    if (isDeskInbox) {
      if (mobileIntelOpen) return ['thread', 'deal_intelligence']
      // Multi-Inbox: every pane (Inbox 1's room included) lives inside the triage plane
      if (multiActive) return ['thread']
      return deskRoomOpen ? ['thread', 'sms_thread'] : ['thread']
    }
    // A desk keeps the list beside the conversation (a mail client, not a phone
    // flow). Both stay mounted; inbox-desktop.css places them side by side on a
    // wide pane and falls back to the phone's one-at-a-time flow in a narrow one.
    if (isModernDesktop) return mobileIntelOpen ? ['thread', 'deal_intelligence'] : ['thread', 'sms_thread']
    if (mobileIntelOpen) return ['deal_intelligence']
    if (mobileThreadOpen) return ['sms_thread']
    return ['thread']
  }, [useMobileInboxFlow, isDeskInbox, deskRoomOpen, isModernDesktop, mobileIntelOpen, mobileThreadOpen, multiActive])

  const viewsToRender = mobilePaneViews ?? renderViews
  const isDealDeskLayout = selectedWorkspacePreset.key === 'deal_desk'
    || (isMultiView
      && renderViews.includes('thread')
      && renderViews.includes('sms_thread')
      && renderViews.includes('deal_intelligence'))
  const isCustomMultiView = isMultiView && isDealDeskLayout
  const isCommandMapView = !isMultiView && activeWorkspaceView === 'command_map'
  const isDealIntelligenceView = !isMultiView && activeWorkspaceView === 'deal_intelligence'
  // Tell the shell when the main window is showing Deal Intelligence, so the
  // sidebar highlights it and not Inbox. A split pane's Inbox does not speak
  // for the main window.
  const inSplitPane = Boolean(useContext(PaneRouteContext))
  const dealIntelShowing = mobileIntelOpen || isDealIntelligenceView
  useEffect(() => {
    if (inSplitPane) return
    publishInboxDealIntelligenceShowing(dealIntelShowing)
  }, [inSplitPane, dealIntelShowing])
  useEffect(() => () => { if (!inSplitPane) publishInboxDealIntelligenceShowing(false) }, [inSplitPane])
  const isMobilePipelineView = isMobile && activeWorkspaceView === 'pipeline'
  const _isEntityGraphView = !isMultiView && activeWorkspaceView === 'entity_graph'
  void _isEntityGraphView
  const isDoubleSided = inboxMode === 'full_double'

  const focusWorkspaceViewOnMobile = useCallback((view: InboxWorkspaceView) => {
    if (!useMobileInboxFlow) {
      setSelectedWorkspaceViews([view])
      return
    }
    if (view === 'deal_intelligence') {
      setMobileIntelOpen(true)
      return
    }
    const routeByView: Partial<Record<InboxWorkspaceView, string>> = {
      command_map: '/map',
      queue: '/queue',
      pipeline: '/pipeline',
      calendar: '/calendar',
      comp_intelligence: '/comp-intelligence',
      buyer_match: '/buyer-match',
      workflow_studio: '/workflow-studio',
      metrics: '/analytics',
      email: '/email-command',
      campaigns: '/campaign-command',
      closing_desk: '/closing-desk',
      entity_graph: '/entity-graph',
    }
    const route = routeByView[view]
    if (route) pushRoutePath(route)
  }, [useMobileInboxFlow])

  useEffect(() => {
    const handleOpenMapForComp = () => {
      if (isMobile && !isRouteFullscreen) {
        focusWorkspaceViewOnMobile('command_map')
        return
      }
      focusWorkspaceView('command_map')
    }
    window.addEventListener('nexus:map-focus-workspace', handleOpenMapForComp)
    return () => window.removeEventListener('nexus:map-focus-workspace', handleOpenMapForComp)
  }, [focusWorkspaceView, focusWorkspaceViewOnMobile, isMobile, isRouteFullscreen])

  const renderWorkspaceStatusShell = () => {
    const statusLabel = selectedWorkspacePreset.status === 'backend_not_ready' ? 'Backend Not Ready' : 'Coming Soon'
    const detail = selectedWorkspacePreset.status === 'backend_not_ready'
      ? 'This workspace preset is wired, but required backend surfaces are not ready yet.'
      : 'This workspace preset is planned and will be enabled as modules ship.'
    return (
      <section className="nx-workspace-status-shell">
        <div className="nx-workspace-status-shell__badge">{statusLabel}</div>
        <h2>{selectedWorkspacePreset.label}</h2>
        <p>{selectedWorkspacePreset.description}</p>
        <small>{detail}</small>
      </section>
    )
  }

  const handleSaveCurrentWorkspaceLayout = () => {
    persistWorkspaceViewOverride(selectedWorkspaceKey, selectedWorkspaceViews)
    lcToast({
      title: 'Layout Saved',
      detail: 'Current workspace active views were saved locally.',
      severity: 'success',
    })
  }

  const handleResetWorkspaceLayout = () => {
    const preset = NEXUS_WORKSPACE_PRESETS.find((workspace) => workspace.key === selectedWorkspaceKey)
    if (!preset) {
      setLayoutState(resetLayoutMode)
      return
    }
    clearWorkspaceViewOverride(selectedWorkspaceKey)
    const nextViews = [...preset.views]
    setSelectedWorkspaceViews(nextViews)
    setWorkspaceWidthOverrides(resolvePresetWidthOverrides(nextViews, preset.widths))
    setLayoutState(resetLayoutMode)
    lcToast({
      title: 'Layout Reset',
      detail: `${preset.label} restored to default active views.`,
      severity: 'success',
    })
  }

  /** S0 — Esc closes the conversation on the desktop hosts (Map / Pipeline / Calendar panes), fields first. */
  const handleHostConversationKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented || !selected) return
    if (layoutState.activeOverlay != null || schedulePanelOpen || commandOpen || debugModalOpen) return
    const target = event.target as HTMLElement | null
    if (target?.closest('[aria-expanded="true"]')) return
    event.preventDefault()
    const tag = target?.tagName
    if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT' || target?.isContentEditable) { target?.blur(); return }
    handleMobileBack()
  }

  const renderSmsThreadPane = (
    paneWidth: ViewWidthPercent = '100',
    layoutMode: ReturnType<typeof getViewLayoutMode> = getViewLayoutMode(paneWidth),
  ) => (
    <section
      className={cls(
        'nx-workspace-pane-surface',
        'nx-workspace-pane-surface--sms-thread',
        `is-width-${paneWidth}`,
        `is-layout-${layoutMode}`,
      )}
      onKeyDown={!isDeskInbox && isModernDesktop ? handleHostConversationKeyDown : undefined}
    >
      {isModernDesktop ? <VisibilityPendingNotice threadKey={selected?.threadKey ?? null} /> : null}
      <ChatThread
        thread={selected}
        onBack={isDeskInbox ? closeDeskRoom : isMobile ? handleMobileBack : undefined}
        closeAffordance={isModernDesktop ? 'close' : 'back'}
        messages={isDeskInbox ? deskMessages : displayedMessagesWithTranslation}
        deskMode={isDeskInbox}
        loading={messagesLoading}
        isSuppressed={selectedSuppressed}
        isStarred={selected?.isStarred ?? false}
        onTogglePin={handleTogglePin}
        onToggleStar={handleToggleStar}
        onToggleArchive={handleToggleArchive}
        onThreadAction={handleOperatorAction}
        onOpenDebug={() => setDebugModalOpen(true)}
        searchQuery={searchQuery}
        layoutMode={layoutMode}
        threadTranslations={threadTranslations}
        sellerLanguageLabel={sellerLanguageLabel}
        isTranslatingThread={threadTranslationLoading}
        onTranslateThread={handleTranslateThread}
        backgroundLoading={contextLoading}
        hasOlderMessages={hasOlderMessages}
        olderMessagesLoading={olderMessagesLoading}
        onLoadOlder={handleLoadOlderMessages}
        selectedParticipant={selectedParticipant}
        masterOwnerHouseholdLabel={masterOwnerHouseholdLabel}
      />

      <ActiveProspectCard
        participants={propertyParticipants}
        selectedParticipant={selectedParticipant}
        prospectName={selected ? resolveThreadPrimaryName(selected) : null}
        loading={propertyParticipantsLoading}
        onSelectParticipant={handleParticipantSelect}
        onTryNextEligible={handleTryNextEligible}
        nextEligiblePreview={nextEligibleContact}
        thread={selected as unknown as Record<string, unknown> | null}
        compact={keyboardOpen}
      />

      {(() => {
        const composerProps = {
          selectedParticipant,
          draftText,
          onSend: handleSend,
          isSending,
          onOpenSchedule: (currentDraft: string) => {
            setScheduledTemplatePayload({ text: currentDraft, template: null })
            setSchedulePanelOpen(true)
          },
          thread: selected,
          threadContext,
          onSendTemplate: handleSendTemplate,
          onQueueTemplate: handleQueueTemplate,
          onScheduleTemplate: handleScheduleTemplate,
          onQuickAction: (action: string) => { void handleOperatorAction(selected?.id ?? '', action) },
          disabled: !selected || selectedSuppressed,
          disabledReason: !selected ? 'Select a thread to compose' : 'Messaging disabled for suppressed thread',
          aiSuggestions: adaptiveSuggestions.length > 0 ? adaptiveSuggestions : (commandIntel?.suggestions ?? []),
          sellerLanguageLabel,
          isSellerLanguageEnglish: isEnglishLanguage(sellerLanguageCode),
          isTranslatingDraft: draftTranslationLoading,
          onTranslateDraft: handleTranslateDraft,
          autoTranslateDraft: !!sellerLanguageCode && !isEnglishLanguage(sellerLanguageCode),
          layoutMode,
        }
        // Desk: the composer owns the one automation signal, read from this conversation.
        return isDeskInbox ? (
          <DeskComposer
            {...composerProps}
            messages={deskMessages}
            queueStatus={deskQueueStatus}
            threadId={selected?.id ?? null}
            onRetryPhase={(messageId) => { if (selected) void handleOperatorAction(selected.id, 'retry_send', { messageId }) }}
          />
        ) : <Composer {...composerProps} />
      })()}
    </section>
  )

  const renderInboxRailPane = (
    paneMode: 'single' | 'multi' = 'single',
    paneWidth: ViewWidthPercent = '100',
  ) => (
    <section
      className={cls(
        'nx-workspace-pane-surface',
        'nx-workspace-pane-surface--thread-rail',
        paneMode === 'single' ? 'is-pane-single' : 'is-pane-multi',
        `is-width-${paneWidth}`,
      )}
    >
      <InboxSidebar
        threads={threads}
        selectedId={inboxHighlightId}
        activeViewFilter={viewFilter}
        onSelect={handleSelect}
        onThreadAction={handleThreadAction}
        savedPreset={savedPreset}
        onApplySavedPreset={applySavedPreset}
        viewCounts={viewCounts}
        onOpenAdvancedFilters={() => setActiveOverlay('filters')}
        activeFilterChips={activeAdvancedFilterChips}
        activeFilterCount={activeAdvancedFilterCount}
        onRemoveFilterChip={handleRemoveAdvancedFilterChip}
        onClearFilters={handleResetFilters}
        onRetryLoad={handleRetryInboxLoad}
        onLoadMore={handleLoadMore}
        canLoadMore={Boolean(data.pagination?.hasMore)}
        recentlyUpdatedThreadIds={recentlyUpdatedThreadIds}
        searchQuery={searchQuery}
        onSearchQueryChange={setSearchQuery}
        sourceMode={sourceMode}
        onSourceModeChange={setSourceMode}
        visibleThreadCount={visibleThreadCount}
        loading={_dataLoading}
        loadingError={data.liveFetchError}
        realtimeStatus={data.realtimeStatus}
        refreshMode={data.refreshMode}
        densityMode={paneMode === 'single' || paneWidth === '75' || paneWidth === '100' ? 'full' : 'compact'}
        inboxMode={paneWidth === '25' ? 'rail25' : paneWidth === '50' ? 'review50' : paneWidth === '75' ? 'ops75' : 'full100'}
        listScrollOffset={sidebarListScrollOffset}
        onListScrollOffsetChange={setSidebarListScrollOffset}
      />
    </section>
  )

  /** INBOX DESKTOP 4.0 — the triage ledger (desk only; the rail above stays for everything else). */
  // Command palette (existing command system): Open / Close / Focus / Set view of Inbox N.
  useEffect(() => {
    if (!isDeskInbox) return
    const onCommand = (event: Event) => {
      const detail = (event as CustomEvent<Record<string, unknown>>).detail ?? {}
      if (detail.kind !== 'inbox_multi') return
      const op = String(detail.op ?? '')
      const pane = Math.round(Number(detail.pane ?? 0)) - 1
      if (op === 'set_count') updateMultiInbox((st) => setMultiCount(st, clampCount(detail.count)))
      else if (op === 'open_beside') updateMultiInbox(openMultiBeside)
      else if (op === 'close' && pane >= 1) updateMultiInbox((st) => closeMultiPane(st, pane))
      else if (op === 'focus' && pane >= 0) updateMultiInbox((st) => focusMultiPane(st, pane))
      else if (op === 'set_view' && pane >= 1 && typeof detail.view === 'string') {
        updateMultiInbox((st) => setMultiPaneLens(st.count > pane ? st : setMultiCount(st, (pane + 1) as PaneCount), pane, detail.view as never))
      }
    }
    window.addEventListener(GLOBAL_COMMAND_ACTION_EVENT, onCommand as EventListener)
    return () => window.removeEventListener(GLOBAL_COMMAND_ACTION_EVENT, onCommand as EventListener)
  }, [isDeskInbox, updateMultiInbox])

  const deskCounts = (data.counts ?? {}) as Record<string, unknown>
  // One tree for 1..4 panes: Inbox 1's ledger is written once; the layout only
  // adds Inboxes 2-4 (and moves Inbox 1's room into its pane) when count > 1.
  const renderDeskLedgerPane = () => (
    <section className={cls('nx-workspace-pane-surface', 'nx-workspace-pane-surface--desk-ledger', multiActive && 'is-multi')}>
      <MultiInboxLayout
        state={multiInbox}
        active={multiActive}
        update={updateMultiInbox}
        primary={(
          <div className={cls('ixm-pane-body', multiActive && deskRoomOpen && 'has-conversation')}>
            <div className="ixm-pane-list" aria-hidden={multiActive && deskRoomOpen ? true : undefined}>
        {linkedMiss ? (
          <div className="ws-linked-note-inset">
            <LinkedNotice text="No conversation for this property" subject={linkedMiss.subject} onDismiss={() => setLinkedMiss(null)} />
          </div>
        ) : null}
        <InboxDeskLedger
          threads={threads}
          hiddenIds={recentlyUpdatedThreadIds}
          lens={deskLens}
          counts={(data.counts ?? {}) as Record<string, unknown>}
          loading={_dataLoading}
          error={data.liveFetchError ? String(data.liveFetchError) : null}
          canLoadMore={Boolean(data.pagination?.hasMore)}
          filteredTotal={typeof (data.pagination as { total?: unknown } | undefined)?.total === 'number' ? (data.pagination as { total: number }).total : null}
          filterChips={activeAdvancedFilterChips}
          selectedId={deskRoomOpen ? (selected?.id ?? null) : null}
          onLens={handleDeskLens}
          onOpenFilters={() => setActiveOverlay('filters')}
          onRemoveFilterChip={handleRemoveAdvancedFilterChip}
          onClearFilters={() => handleDeskLens('priority')}
          onOpen={handleDeskOpen}
          onLoadMore={handleLoadMore}
          onRetry={handleRetryInboxLoad}
          onSnooze={handleDeskSnooze}
          onMarkRead={handleDeskMarkRead}
          onOpenBeside={handleDeskOpenBeside}
          onBulkChanged={handleDeskBulkChanged}
          scheduledPanel={deskLens === 'scheduled'
            ? <ScheduledFollowupsPanel onOpenThread={(threadKey) => openInboxThread({ threadKey })} />
            : undefined}
          headerExtra={isDeskInbox ? (
            <MultiInboxCountControl count={multiInbox.count} onChange={(n) => updateMultiInbox((st) => setMultiCount(st, n))} />
          ) : undefined}
          idPrefix="ixm-1-opt"
          ariaLabel={multiActive ? 'Inbox 1' : undefined}
        />
            </div>
            {multiActive && deskRoomOpen ? (
              <div className="ixm-conversation ixm-conversation--primary">
                <PaneConversationHeader paneLabel="Inbox 1" title={selected ? resolveThreadPrimaryName(selected) || 'Conversation' : 'Conversation'} subtitle={selected ? resolveThreadAddressLine(selected) || null : null} onClose={closeDeskRoom} />
                {renderSmsThreadPane()}
              </div>
            ) : null}
          </div>
        )}
        secondaries={[1, 2, 3].filter((n) => multiActive && n < multiInbox.count).map((index) => (
          <InboxSecondaryPane
            key={multiInbox.panes[index].id}
            index={index}
            pane={multiInbox.panes[index]}
            counts={deskCounts}
            focused={multiInbox.focused === index}
            visible
            sameAsPane={sameViewAs(multiInbox, index, { lens: deskLens, q: searchQuery })}
            update={updateMultiInbox}
            onClosePane={() => updateMultiInbox((st) => closeMultiPane(st, index))}
            onOpenBeside={multiInbox.count < 4 ? () => updateMultiInbox(openMultiBeside) : null}
            onOpenAppBeside={handleDeskOpenBeside}
            onChanged={() => { void refreshInboxCounts() }}
          />
        ))}
      />
    </section>
  )

  const wrapWorkspaceSurface = (
    view: InboxWorkspaceView,
    paneWidth: ViewWidthPercent,
    layoutMode: ReturnType<typeof resolveLayoutModeForPane>,
    surfaceClass: string,
    children: ReactNode,
  ) => (
    <section
      className={cls(
        'nx-workspace-surface',
        surfaceClass,
        `is-view-${view}`,
        `is-width-${paneWidth}`,
        `is-layout-${layoutMode}`,
      )}
      style={{ height: '100%', minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}
    >
      {children}
    </section>
  )

  const renderWorkspacePane = (
    view: InboxWorkspaceView,
    paneMode: 'single' | 'multi' = 'single',
    paneWidth: ViewWidthPercent = '100',
  ) => {
    const layoutMode = resolveMobileAwareLayoutMode(
      view,
      workspaceFlexBases[view] ?? Number(paneWidth),
      workspaceWidthOverrides[view] ?? paneWidth,
      isMobile,
    )

    if (view === 'thread') {
      return isDeskInbox ? renderDeskLedgerPane() : renderInboxRailPane(paneMode, paneWidth)
    }

    if (view === 'sms_thread') {
      return renderSmsThreadPane(paneWidth, layoutMode)
    }

    if (view === 'list') {
      return wrapWorkspaceSurface(
        view,
        paneWidth,
        layoutMode,
        'nx-workspace-surface--list-compact',
        <InboxConversationTable
          threads={filtered}
          selectedId={inboxHighlightId}
          sort={tableSort}
          density={paneMode === 'multi' && paneWidth === '75' ? 'compact' : tableDensity}
          layoutMode={layoutMode}
          statCounts={listStatCounts}
          onSortChange={setTableSort}
          onDensityChange={setTableDensity}
          onSelect={handleSelect}
        />,
      )
    }

    if (view === 'entity_graph') {
      return (
        <section
          className={cls(
            'nx-workspace-surface',
            'nx-workspace-surface--entity-graph',
            `is-view-${view}`,
            `is-width-${paneWidth}`,
            `is-layout-${layoutMode}`,
          )}
          style={{ overflow: 'hidden', height: '100%', display: 'flex', flexDirection: 'column' }}
        >
          <EntityGraphWorkspace
            paneWidth={paneWidth}
            themeMode={layoutState.theme}
            universalContext={universalEntityContext}
            onUniversalContextChange={handleUniversalEntityContextChange}
            onAction={handleEntityGraphAction}
            onSelectThreadKey={(threadKey) => {
              const match = findThreadByRef(threads, threadKey)
              if (match) handleSelectInView(match.id)
              else setActiveContext({ threadKey, ...activeInboxFromUniversalContext(universalEntityContext, 'entity_graph') }, { openThread: true })
            }}
          />
        </section>
      )
    }

    if (view === 'command_map') {
      return (
        <section className={cls('nx-workspace-surface', 'nx-workspace-surface--map', `is-view-${view}`, `is-width-${paneWidth}`, `is-layout-${layoutMode}`)}>
          <div className="nx-map-right-body nx-map-right-body--workspace">
            <WorkspaceSuspense>
            <InboxCommandMap
              threads={mapThreads}
              visibleThreads={filtered}
              selectedThread={mapSelectedThread}
              activePropertyId={activeContext?.propertyId ?? null}
              selectedThreadMessages={displayedMessages}
              selectedThreadMessagesLoading={messagesLoading}
              quickReplyDraft={draftText}
              onQuickReplyDraftChange={setDraftText}
              onQuickReplySend={(text) => handleSend(text)}
              quickReplyDisabled={selectedSuppressed || isSending}
              zoomedIn
              sourceMode={mapSourceMode}
              onSourceModeChange={setMapSourceMode}
              onSelectThreadId={handleSelectInView}
              onSelectSellerContext={handleMapSellerContext}
              onSelectActivity={handleActivityNavigation}
              onBackgroundClick={() => {}}
              onOpenDealIntelligence={handleOpenDealIntelligence}
              buyerCommandData={buyerCommandData}
              buyerFilters={buyerFilters}
              onBuyerFiltersChange={(patch) => setBuyerFilters((current) => ({ ...current, ...patch }))}
              selectedBuyerKey={selectedBuyerKey}
              onSelectBuyerKey={setSelectedBuyerKey}
              initialMapStyleMode={commandMapTheme}
              onStateChange={(state) => {
                setCommandMapTheme(state.mapStyleMode)
                setCommandMapMarket(state.filters.market || '')
              }}
              fullHeight={paneMode === 'single'}
              layoutMode={layoutMode}
              mobileConversationOpen={useMobileInboxFlow && mobileThreadOpen}
              paused={heavyLoadPaused}
            />
            </WorkspaceSuspense>
          </div>
        </section>
      )
    }

    if (view === 'deal_intelligence') {
      return (
        <IntelligencePanel
          thread={workspaceThread}
          threadContext={threadContext}
          intelligence={threadIntelligence}
          dealContext={canonicalSelectedContext}
          onStatusChange={handleStatusChange}
          onStageChange={handleStageChange}
          onCollapse={useMobileInboxFlow ? () => setMobileIntelOpen(false) : undefined}
          onOpenMap={() => focusWorkspaceViewOnMobile('command_map')}
          onOpenComps={() => focusWorkspaceViewOnMobile('comp_intelligence')}
          onOpenDossier={() => handleOpenDealIntelligence(workspaceThread?.id ?? null)}
          onOpenSellerAutomation={() => handleOpenSellerAutomation(workspaceThread?.id ?? null)}
          onOpenAi={() => setActiveOverlay('ai')}
          messages={displayedMessages}
          panelMode={
            paneMode === 'single' || paneWidth === '75' || paneWidth === '100'
              ? 'full'
              : paneWidth === '25' || paneWidth === '50'
                ? 'half'
                : 'default'
          }
          layoutMode={layoutMode}
        />

      )
    }

    if (view === 'pipeline') {
      return wrapWorkspaceSurface(
        view,
        paneWidth,
        layoutMode,
        'nx-workspace-surface--kanban',
        <WorkspaceSuspense>
          <PipelineWorkspace
            selectedId={workspaceThread?.id ?? effectiveActiveContext.threadKey ?? null}
            externalContext={effectiveActiveContext}
            layoutMode={layoutMode}
            onSelect={handleSelectInView}
            onAnchorThread={anchorThreadSelection}
            onEstablishContext={(ctx) => setActiveContext(ctx, { preserveCurrentViews: true })}
            onSyncOpportunity={syncOpportunityContext}
            onClearOpportunityPreview={clearOpportunityPreview}
            onOpenCommandView={(threadId) => {
              if (threadId) handleSelect(threadId)
              handleFocusWorkspaceView('sms_thread')
            }}
            onOpenDealIntelligence={handleOpenDealIntelligence}
            onOpenSellerAutomation={(opp) => {
              openSellerAutomationStudioFromEntity({
                propertyId: opp.primary_property_id,
                prospectId: opp.prospect_id,
                masterOwnerId: opp.master_owner_id,
                threadKey: opp.primary_thread_key,
                preservePath: true,
              })
              setSelectedWorkspaceViews(['workflow_studio'])
            }}
            onAction={handleOperatorAction}
          />
        </WorkspaceSuspense>,
      )
    }

    if (view === 'queue') {
      return wrapWorkspaceSurface(
        view,
        paneWidth,
        layoutMode,
        'nx-workspace-surface--queue',
        <QueuePage
          externalContext={effectiveActiveContext}
          layoutMode={layoutMode}
          paneWidth={paneWidth}
          onSelectItem={(queueItem) => {
            if (isMobile) return
            const linkedThread = queueItem.linkedInboxThreadId
              ? findThreadByRef(threads, queueItem.linkedInboxThreadId)
              : undefined
            if (linkedThread) {
              handleSelectInView(linkedThread.id)
              return
            }
            setActiveContext(buildContextFromQueueItem(queueItem, 'queue'), { preserveCurrentViews: true })
          }}
        />,
      )
    }

    if (view === 'calendar') {
      // Phones get the time command surface; desktop keeps the execution grid.
      if (isMobile) {
        return (
          <section className={cls('nx-workspace-surface', 'nx-workspace-surface--calendar', `is-view-${view}`, `is-width-${paneWidth}`, `is-layout-${layoutMode}`)}>
            <WorkspaceSuspense>
              <CalendarSurface />
            </WorkspaceSuspense>
          </section>
        )
      }
      return (
        <section className={cls('nx-workspace-surface', 'nx-workspace-surface--calendar', `is-view-${view}`, `is-width-${paneWidth}`, `is-layout-${layoutMode}`)}>
          <InboxCalendarView
            threads={filtered}
            selectedThread={workspaceThread}
            selectedId={workspaceThread?.id ?? null}
            layoutMode={layoutMode}
            onSelectThread={handleSelectInView}
            onSelectEvent={handleSelectCalendarEvent}
            onOpenDealIntelligence={handleOpenDealIntelligence}
          />
        </section>
      )
    }

    if (view === 'metrics') {
      return (
        <section className={cls('nx-workspace-surface', 'nx-workspace-surface--metrics', `is-view-${view}`, `is-width-${paneWidth}`, `is-layout-${layoutMode}`)}>
          <WorkspaceSuspense>
            {/**
              * The war room is the PRIMARY content of this view, so it must not
              * be paused by the Inbox's own message loading. heavyLoadPaused
              * exists to stop heavy side-panels competing with the thread list;
              * when metrics IS the active surface there is nothing to yield to.
              * On the /analytics route that pause never lifted, leaving the
              * dashboard permanently blank.
              */}
            {/**
              * §7 — on a phone this is the GEOGRAPHIC intelligence surface, not the
              * war room's 25% desktop KPI rail.
              *
              * MetricsRail25 is a correct narrow desktop pane and was the only thing
              * mobile could reach: a vertical stack of tiles with no map at all. The
              * drill-down reads the same war-room endpoint, so the two surfaces
              * cannot disagree about a number — they disagree only about what a
              * phone should be shown first.
              */}
            {isMobile
              ? <AnalyticsSurface />
              : <MetricsWarRoom layoutMode={layoutMode} paneWidth={paneWidth} paused={false} />}
          </WorkspaceSuspense>
        </section>
      )
    }

    if (view === 'comp_intelligence') {
      return (
        <section className={cls('nx-workspace-surface', 'nx-workspace-surface--map', `is-view-${view}`, `is-width-${paneWidth}`, `is-layout-${layoutMode}`)}>
          <WorkspaceSuspense>
          {/*
              §43 — ONE CANONICAL IMPLEMENTATION PER CAPABILITY.

              This was `{COMP_V4_ENABLED ? <V4/> : <V3/>}`, and COMP_V4_ENABLED was
              `import.meta.env.DEV && localStorage["nx.comp.v4"] !== "0"`. So DEVELOPMENT
              rendered V4 and PRODUCTION rendered V3: two different generations of the
              same capability, selected by build mode.

              That is not a harmless flag. Every local test of Comp Intelligence was
              exercising code that never ships, and production behaviour was never
              exercised locally at all. It is why the mobile composition measured green on
              deployed staging and production while rendering nothing in dev — `.ci-m`
              lives under the canonical workspace, and dev never mounted it.

              V3 is canonical: production serves it, the acquisition path qualifies from
              it, and the mobile composition is built on it. V4 is an unfinished rebuild
              and keeps its own dev-only harness route (see app/routes.tsx), which is
              legitimate engineering infrastructure — it is simply not the product.
          */}
            <CompIntelligenceWorkspace
              thread={workspaceThread}
              dealContext={canonicalSelectedContext}
              paused={heavyLoadPaused}
              paneWidth={paneWidth}
              layoutMode={layoutMode}
              /**
               * The workspace needs to know it is on a PHONE, which `layoutMode`
               * cannot tell it: 'compact' also describes a 25% desktop pane, and the
               * desktop compact rules hide the map column entirely — the one thing
               * §10 requires mobile to keep.
               */
              isMobile={isMobile}
            />
          </WorkspaceSuspense>
        </section>
      )
    }

    if (view === 'buyer_match') {
      return (
        <section className={cls('nx-workspace-surface', 'nx-workspace-surface--map', `is-view-${view}`, `is-width-${paneWidth}`, `is-layout-${layoutMode}`)}>
          <WorkspaceSuspense>
          {/*
            §43 — same correction as Comp Intelligence above: this was
            `{BUYER_MATCH_V4_ENABLED ? <V4/> : <canonical/>}` with the flag gated on
            `import.meta.env.DEV`, so dev and production ran different Buyer Match
            implementations. V4 keeps its dev-only harness route.
          */}
            <BuyerMatchWorkspace
              paused={heavyLoadPaused}
              dealContext={canonicalSelectedContext}
              propertySnapshot={{
                property_id: canonicalSelectedContext?.propertyId || '',
                address: canonicalSelectedContext?.propertyAddress || 'Property Unknown',
                market: canonicalSelectedContext?.market || '',
                zip: canonicalSelectedContext?.propertyZip || '',
                state: canonicalSelectedContext?.propertyState || '',
                county: canonicalSelectedContext?.propertyCounty || '',
                property_type: canonicalSelectedContext?.property_type || '',
                asset_class: canonicalSelectedContext?.property_type || '',
                beds: (canonicalSelectedContext?.property as Record<string, unknown> | null)?.total_bedrooms as number | null,
                baths: (canonicalSelectedContext?.property as Record<string, unknown> | null)?.total_baths as number | null,
                sqft: (canonicalSelectedContext?.property as Record<string, unknown> | null)?.building_square_feet as number | null,
                estimated_value: canonicalSelectedContext?.estimatedValue || null,
                arv: canonicalSelectedContext?.estimated_arv || canonicalSelectedContext?.estimatedValue || null,
                purchase_price: canonicalSelectedContext?.cashOffer || null,
                dispo_strategy: (canonicalSelectedContext?.property as Record<string, unknown> | null)?.dispo_strategy as string || '',
              }}
              paneWidth={paneWidth}
              apiBase="/api/cockpit"
            />
          </WorkspaceSuspense>
        </section>
      )
    }

    if (view === 'campaigns') {
      return (
        <section className={cls('nx-workspace-surface', 'nx-workspace-surface--campaigns', `is-view-${view}`, `is-width-${paneWidth}`, `is-layout-${layoutMode}`)} style={{ overflow: 'hidden', height: '100%', display: 'flex', flexDirection: 'column' }}>
          <WorkspaceSuspense>
          <InboxCampaignView
            selectedThread={workspaceThread}
            paneWidth={paneWidth}
            layoutMode={layoutMode}
          />
          </WorkspaceSuspense>
        </section>
      )
    }

    if (view === 'email') {
      return (
        <section className={cls('nx-workspace-surface', 'nx-workspace-surface--campaigns', `is-view-${view}`, `is-width-${paneWidth}`, `is-layout-${layoutMode}`)} style={{ overflow: 'hidden', height: '100%', display: 'flex', flexDirection: 'column' }}>
          <EmailCommandCenter
            paneWidth={paneWidth}
          />
        </section>
      )
    }

    if (view === 'workflow_studio') {
      return (
        <section className={cls('nx-workspace-surface', 'nx-workspace-surface--workflow-studio', 'wfs2-isolation-root', `is-view-${view}`, `is-width-${paneWidth}`, `is-layout-${layoutMode}`)} style={{ overflow: 'hidden', height: '100%', display: 'flex', flexDirection: 'column' }}>
          <WorkflowStudioV2
            paneWidth={paneWidth}
            layoutMode={layoutMode}
          />
        </section>
      )
    }

    if (view === 'closing_desk') {
      return wrapWorkspaceSurface(
        view,
        paneWidth,
        layoutMode,
        'nx-workspace-surface--closing-desk',
        <WorkspaceSuspense>
          <ClosingDeskView />
        </WorkspaceSuspense>,
      )
    }

    return renderSmsThreadPane()
  }

  return (
    <WatchlistProvider>
    <div
      id="nx-inbox-root"
      ref={deskRootRef}
      onKeyDown={isDeskInbox ? handleDeskKeyDown : undefined}
      data-nexus-theme={activeNexusThemeId}
      data-nexus-accent={activeAccentPalette}
      className={cls(
        'nx-premium-inbox nx-inbox',
        isDeskInbox && 'is-desk-inbox',
        ...layoutClasses,
        isRouteFullscreen && 'is-route-fullscreen',
        useFullscreenShell && 'is-workspace-fullscreen',
        isMobilePipelineView && 'is-mobile-pipeline',
        isCommandMapView && 'is-command-view-active',
        `is-workspace-${activeWorkspaceView}`,
        isCustomMultiView && 'is-deal-desk-layout',
        isMultiView && 'is-multi-view-active',
      )}
    >
      <NexusTopBar
        onSelectSearchResult={handleSelect}
        topSearchQuery={topSearchQuery}
        onTopSearchQueryChange={setTopSearchQuery}
        topSearchGroups={topSearchGroups}
        topSearchLoading={topSearchLoading}
        onExecuteTopSearchResult={handleExecuteTopSearchResult}
        selectedThread={workspaceThread}
        isSuppressed={selectedSuppressed}
        notificationCount={data.unreadCount}
        queueProcessorHealth={queueProcessorHealth}
        queueControlDiagnostics={queueControlDiagnostics}
        queueProcessorHealthLoading={queueProcessorHealthLoading}
        /**
         * BOTH authorities, because the surface that calls this shows both.
         *
         * `refreshQueueHealth` alone leaves the queue control diagnostics unread, and
         * the control read is what carries the operating mode and the live caps. The
         * mobile Q surface calls this on open — inside the 10s background-bootstrap
         * gap — so refreshing only half of it left the posture reading "Reading…"
         * indefinitely while the counts filled in around it.
         */
        onRefreshQueueHealth={() => {
          void refreshQueueHealth()
          void refreshQueueControl()
        }}
        queueCommandMode={queueCommandMode}
        queueCommandCaps={queueCommandCaps}
        queueCommandActionLoading={queueCommandActionLoading}
        onQueueCommandModeChange={handleQueueCommandModeChange}
        onQueueCommandCapsChange={handleQueueCapsChange}
        onRunSafeBatch={handleRunSafeBatch}
        onQueueMore={handleQueueMoreNow}
        onRunQueueNow={handleRunQueueNow}
        onEmergencyPause={handleEmergencyPause}
        onReprocessPaused={handleReprocessPaused}
        onRetryFailed={handleRetryFailedQueue}
        onReconcileDelivery={handleReconcileDelivery}
        onCancelStaleFollowUps={handleCancelStaleFollowUps}
        autonomyModel={autonomyModel}
        activeViewKey={activeWorkspaceView}
        activeViewKeys={activeViewMenuKeys}
        activeViewChips={activeViewChips}
        onToggleActiveViewChip={handleToggleActiveViewChip}
        activeThemeId={activeNexusThemeId}
        activeAccentId={activeAccentPalette}
        onSelectTheme={(themeId) => {
          setLayoutState((current) => ({ ...current, theme: themeId === 'light' ? 'light' : 'dark' }))
          updateSetting('nexusTheme', themeId)
          applyThemeToDOM()
        }}
        onSelectAccent={(accent) => {
          setActiveAccentPalette(accent)
          updateSetting('accentPalette', accent)
          applyThemeToDOM()
        }}
        activeOverlay={activeOverlay}
        onOpenOverlay={setActiveOverlay}
        onCloseOverlay={() => setActiveOverlay(null)}
        activeWorkspaceKey={selectedWorkspaceKey}
        activeWorkspaceLabel={activeWorkspaceLabel}
        contextSubtitle={activeContextSubtitle}
        actionCenterCounts={{
          loading: _dataLoading,
          humanReview: viewCounts.needs_review ?? 0,
          followUps: viewCounts.follow_up ?? 0,
          failedSends: queueProcessorHealth?.failedTodayCount ?? viewCounts.failed ?? 0,
          decisionsRequired: viewCounts.needs_review ?? 0,
          closingTasks: null,
          systemTasks: null,
        }}
        onNavigateInboxView={handleNavigateInboxView}
        onOpenQueueCommand={() => pushRoutePath('/queue')}
        authReady={Boolean(user)}
        authLoading={authLoading}
        onSignOut={() => { void signOut() }}
        profileInitials={(user?.email?.slice(0, 2) ?? 'RK').toUpperCase()}
        workspaceOptions={NEXUS_WORKSPACE_PRESETS.map((workspace) => ({
          key: workspace.key,
          label: workspace.label,
          description: workspace.description,
          statusLabel: workspace.status === 'ready' ? undefined : workspace.status === 'backend_not_ready' ? 'Backend not ready' : 'Coming soon',
        }))}
        onSelectWorkspace={handleSelectWorkspace}
        viewOptions={WORKSPACE_VIEW_MENU_OPTIONS.map((view) => ({
          key: view.key,
          label: view.label,
          description: view.description,
          statusLabel: view.status ? (view.status === 'backend_not_ready' ? 'Backend not ready' : 'Coming soon') : undefined,
        }))}
        onSelectView={handleSelectWorkspaceView}
        activeViewWidths={workspaceWidths as Partial<Record<string, ViewWidthPercent>>}
        onSelectViewWidth={handleSelectWorkspaceViewWidth}
        onSaveCurrentLayout={handleSaveCurrentWorkspaceLayout}
        onWorkspaceSettings={() => lcToast({ title: 'Workspace Settings', detail: 'Workspace settings panel is not available yet.', severity: 'warning' })}
        onOpenMap={() => setSelectedWorkspaceViews(['command_map'])}
        onOpenDossier={() => handleOpenDealIntelligence(selected?.id ?? null)}
        onOpenAi={() => setActiveOverlay('ai')}
        onOpenKeys={() => setActiveOverlay('keys')}
        onOpenKpis={() => pushRoutePath('/analytics')}
        onOpenActivity={() => setActiveOverlay('activity')}
        onOpenTasks={() => handleNavigateInboxView('needs_review')}
        onResetLayout={handleResetWorkspaceLayout}
        dryRun={autonomyControls.dryRun}
        onToggleDryRun={() => setAutonomyControls(prev => ({ ...prev, dryRun: !prev.dryRun }))}
      />
      {workspaceBlocked ? (
        <div className="nx-inbox-shell nx-inbox-shell--workspace-status">{renderWorkspaceStatusShell()}</div>
      ) : useFullscreenShell ? (
        <div
          className={cls(
            'nx-fullscreen-app-shell',
            `is-view-${activeWorkspaceView}`,
            isMobilePipelineView && 'is-mobile-pipeline',
            isDealIntelligenceView && 'nx-deal-intelligence-fullscreen',
            activeWorkspaceView === 'closing_desk' && 'is-view-closing_desk',
          )}
        >
          {renderWorkspacePane(activeWorkspaceView, 'single', '100')}
        </div>
      ) : (
      <div
        ref={(node) => { if (node) markInboxShellReady() }}
        className={cls(
          'nx-inbox-shell',
          isMobile && !useFullscreenShell && 'is-mobile-inbox',
          isMobile && mobileThreadOpen && 'm-thread-open',
          mobileSidebarOpen && 'm-sidebar-open',
          mobileIntelOpen && 'm-intel-open',
        )}
        onClick={(e) => {
          const target = e.target as HTMLElement
          if (target.classList.contains('nx-inbox-shell')) {
            setMobileSidebarOpen(false)
            setMobileIntelOpen(false)
          }
        }}
      >
        {/* Mobile panel toggle buttons */}
        <div className="nx-mobile-panel-toggles nx-mobile-only">
          <button
            type="button"
            className="nx-mobile-panel-toggle"
            onClick={() => { setMobileSidebarOpen(v => !v); setMobileIntelOpen(false) }}
          >
            ☰ Threads
          </button>
        </div>

        {isDoubleSided && (
          <InboxSidebar
            threads={threads}
            selectedId={selected?.id ?? null}
            activeViewFilter={rightViewFilter}
            onSelect={handleSelect}
            onThreadAction={handleThreadAction}
            savedPreset={rightSavedPreset}
            onApplySavedPreset={applyRightSavedPreset}
            viewCounts={viewCounts}
            onOpenAdvancedFilters={() => setActiveOverlay('filters')}
            activeFilterChips={activeAdvancedFilterChips}
            activeFilterCount={activeAdvancedFilterCount}
            onRemoveFilterChip={handleRemoveAdvancedFilterChip}
            onClearFilters={handleResetFilters}
            onRetryLoad={handleRetryInboxLoad}
            onLoadMore={handleLoadMore}
            canLoadMore={Boolean(data.pagination?.hasMore)}
            recentlyUpdatedThreadIds={recentlyUpdatedThreadIds}
            searchQuery={searchQuery}
            onSearchQueryChange={setSearchQuery}
            sourceMode={sourceMode}
            onSourceModeChange={setSourceMode}
            visibleThreadCount={visibleThreadCount}
            loading={_dataLoading}
            loadingError={data.liveFetchError}
            realtimeStatus={data.realtimeStatus}
            refreshMode={data.refreshMode}
            densityMode="compact"
            inboxMode="review50"
            listScrollOffset={sidebarListScrollOffset}
            onListScrollOffsetChange={setSidebarListScrollOffset}
          />
        )}

        <main
          className={cls(
            'nx-inbox-center',
            isMultiView && 'is-multi-view-shell',
            activeWorkspaceView === 'list' && 'is-list-mode',
            isDealIntelligenceView && 'is-dossier-mode',
            activeWorkspaceView === 'pipeline' && 'is-pipeline-mode',
            activeWorkspaceView === 'queue' && 'is-queue-mode',
            activeWorkspaceView === 'calendar' && 'is-calendar-mode',
            activeWorkspaceView === 'metrics' && 'is-metrics-mode',
            activeWorkspaceView === 'comp_intelligence' && 'is-comp-mode',
            activeWorkspaceView === 'buyer_match' && 'is-buyer-mode',
            activeWorkspaceView === 'campaigns' && 'is-campaigns-mode',
            activeWorkspaceView === 'workflow_studio' && 'is-workflow-studio-mode',
            activeWorkspaceView === 'entity_graph' && 'is-entity-graph-mode',
            isCommandMapView && 'is-command-map-mode',
          )}
        >
          {dossierOpen && (
            <MapDossierDrawer
              mode="dossier"
              thread={workspaceThread}
              context={threadContext}
              full={dossierFull}
              onToggleFull={() => setDossierFull((full) => !full)}
              onClose={() => setActiveOverlay(null)}
            />
          )}

          {isMultiView || isDeskInbox ? (
            <section
              className={cls('nx-workspace-split-grid', isDeskInbox && 'ixd-split')}
              data-room={deskSplitRoomState({ isDeskInbox, multiActive, deskRoomOpen, deskRoomClosing })}
            >
              {viewsToRender.map((view) => {
                const paneWidth = workspaceWidths[view] ?? '25'
                const flexBasis = workspaceFlexBases[view] ?? Number(paneWidth)
                const layoutMode = resolveMobileAwareLayoutMode(
                  view,
                  flexBasis,
                  workspaceWidthOverrides[view] ?? paneWidth,
                  isMobile,
                )
                const mobilePaneStyle = useMobileInboxFlow
                  ? { flex: '1 1 auto', maxWidth: '100%', minWidth: 0 }
                  : { flex: `1 1 ${flexBasis}%`, maxWidth: `${flexBasis}%`, minWidth: 0 }
                return (
                  <div
                    key={view}
                    className={cls(
                      'nx-workspace-pane',
                      `is-view-${view}`,
                      `is-width-${paneWidth}`,
                      `is-layout-${layoutMode}`,
                      view === activeWorkspaceView && 'is-primary',
                      isDeskInbox && view === 'sms_thread' && 'is-desk-room',
                    )}
                    style={mobilePaneStyle}
                    tabIndex={isDeskInbox && view === 'sms_thread' ? -1 : undefined}
                  >
                    {renderWorkspacePane(view, 'multi', paneWidth)}
                  </div>
                )
              })}
            </section>
          ) : (
            renderWorkspacePane(activeWorkspaceView, 'single', '100')
          )}
        </main>

        {mapOpen && !isCommandMapView ? (
          <aside className="nx-map-right-panel">
            <div className="nx-map-right-header">
              <span className="nx-map-right-header__title">
                <Icon name="map" />
                Map View
                <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>
                  · {mapMode === 'side' ? '25%' : mapMode === 'half' ? '50%' : mapMode === 'seventy_five' ? '75%' : 'Full'}
                </span>
              </span>
              <div className="nx-map-right-header__actions">
                <button
                  type="button"
                  title="Expand map (\\)"
                  onClick={() => setLayoutState(cycleMapMode)}
                >
                  <Icon name="maximize" />
                </button>
                <button
                  type="button"
                  title="Close map (⌘M)"
                  onClick={() => setLayoutState(closeMapMode)}
                >
                  <Icon name="close" />
                </button>
              </div>
            </div>
            <div className="nx-map-right-body">
              <InboxCommandMap
                threads={mapThreads}
                visibleThreads={filtered}
                selectedThread={mapSelectedThread}
                activePropertyId={activeContext?.propertyId ?? null}
                selectedThreadMessages={displayedMessages}
                selectedThreadMessagesLoading={messagesLoading}
                quickReplyDraft={draftText}
                onQuickReplyDraftChange={setDraftText}
                onQuickReplySend={(text) => handleSend(text)}
                quickReplyDisabled={selectedSuppressed || isSending}
                zoomedIn={mapMode !== 'side'}
                sourceMode={mapSourceMode}
                onSourceModeChange={setMapSourceMode}
              onSelectThreadId={handleSelectInView}
              onSelectSellerContext={handleMapSellerContext}
              onBackgroundClick={() => {}}
              onOpenDealIntelligence={handleOpenDealIntelligence}
              buyerCommandData={buyerCommandData}
              buyerFilters={buyerFilters}
              onBuyerFiltersChange={(patch) => setBuyerFilters((current) => ({ ...current, ...patch }))}
              selectedBuyerKey={selectedBuyerKey}
              onSelectBuyerKey={setSelectedBuyerKey}
              initialMapStyleMode={commandMapTheme}
              onStateChange={(state) => {
                setCommandMapTheme(state.mapStyleMode)
                setCommandMapMarket(state.filters.market || '')
              }}
              mobileConversationOpen={useMobileInboxFlow && mobileThreadOpen}
            />
          </div>
        </aside>
        ) : null}
      </div>
      )}

      <AdvancedFiltersModal
        open={activeOverlay === 'filters'}
        stageFilter={stageFilter}
        viewFilter={isDeskInbox ? 'all_conversations' : viewFilter}
        inboxBucket={isDeskInbox ? 'all' : viewFilter === 'all_conversations' ? 'all' : viewFilter}
        advancedFilters={advancedFilters}
        onAdvancedFiltersChange={setAdvancedFilters}
        onReset={isDeskInbox ? () => handleDeskLens('priority') : handleResetFilters}
        onClose={() => setActiveOverlay(null)}
        // Desk: filters are their own lens over ALL conversations, with their own
        // count — never a canonical bucket re-read through the legacy category.
        onApply={isDeskInbox
          ? (payload) => handleApplyAdvancedFilters({ ...payload, view: 'all_conversations' })
          : handleApplyAdvancedFilters}
      />

      {activeOverlay === 'activity' && (
        <InboxActivityPanel
          threadKey={selected?.threadKey}
          onClose={() => setActiveOverlay(null)}
          onViewThread={(key) => {
            const t = threads.find((thread) => thread.threadKey === key)
            if (t) handleSelect(t.id)
            setActiveOverlay(null)
          }}
        />
      )}

      {aiOpen
        ? createPortal(
            <LiveCopilotChat
              thread={selected}
              onClose={() => setActiveOverlay(null)}
            />,
            document.body,
          )
        : null}

      {keysOpen && <InboxUtilityDrawer type="keys" thread={selected} onClose={() => setActiveOverlay(null)} />}


      <InboxCommandPalette
        open={commandOpen}
        onClose={() => setCommandOpen(false)}
        hasThread={!!selected}
        commands={commandPaletteCommands}
      />

      <InboxSchedulePanel
        open={schedulePanelOpen}
        onClose={() => {
          setSchedulePanelOpen(false)
          setScheduledTemplatePayload(null)
        }}
        thread={selected}
        onSchedule={(time) => {
          setScheduledTime(time)
          setSchedulePanelOpen(false)
          const payload = scheduledTemplatePayload ?? { text: draftText, template: null }
          if (!selected || !payload.text.trim()) {
            lcToast({ title: 'Schedule Failed', detail: 'No message available to schedule.', severity: 'warning' })
            return
          }
          void (async () => {
            const scheduled = await scheduleComposerMessage({ thread: selected, text: payload.text, template: payload.template, threadContext, at: time.iso, label: time.label })
            if (scheduled) {
              setDraftText('')
              setScheduledTemplatePayload(null)
              /*
               * The queue row exists the moment this resolves, so Scheduled is
               * already wrong until the list and the counts are re-read. Every
               * other state-changing path in this file refreshes; this one only
               * cleared the composer, which read as "the schedule didn't take"
               * -- the thread stayed where it was and the badge did not move
               * until the next poll happened to come around.
               *
               * Counts and list are refreshed together because the Scheduled
               * badge and the Scheduled row come from the same predicate; moving
               * one without the other is the count-disagrees-with-its-own-list
               * bug this codebase has already had once.
               */
              void refreshInboxCounts()
              void refreshInbox()
            }
          })()
        }}
      />
      {contextLoading && <div hidden>Loading context</div>}
      {scheduledTime && <div hidden>{scheduledTime.label}</div>}
      {debugModalOpen && (
        <ThreadDebugModal
          isOpen={debugModalOpen}
          onClose={() => setDebugModalOpen(false)}
          thread={selected}
          messages={selectedMessages}
          intelligence={threadIntelligence}
        />
      )}
    </div>
    </WatchlistProvider>
  )
}

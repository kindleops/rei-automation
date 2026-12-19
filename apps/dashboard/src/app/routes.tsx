import { Suspense, type ReactNode } from 'react'

import { FullscreenAppShell } from '../shared/FullscreenAppShell'
import { lazyWithRecovery } from '../shared/build-freshness/lazy-with-recovery'
import { canonicalizeRoutePath } from '../domain/app-registry/app-registry'

import type { AcquisitionWorkspaceModel } from '../domain/acquisition/acquisition.types'
import type { QueueModel } from '../domain/queue/queue.types'

/**
 * ── Route-level code splitting ────────────────────────────────────────────────
 * Every view below used to be imported statically, which collapsed the entire app
 * into ONE chunk: production shipped a single 4.3 MB JS file and a single 2.5 MB
 * CSS file (measured on ops.leadcommand.ai — the built output contained exactly two
 * asset files). On a cold load that meant ~5.2s of asset transfer before any React
 * code ran, and domInteractive at ~10.3s on desktop broadband. On a phone over
 * cellular that window is long enough that the operator sees a blank page and
 * concludes the surface crashed.
 *
 * Splitting per route means a cold load only pays for the shell plus the one view
 * being opened, and Vite emits that view's CSS as a separate chunk too. The data
 * loaders are imported dynamically for the same reason — their domain/adapter
 * dependency trees are large and are only needed by the route that uses them.
 *
 * These MUST stay lazy: adding a static import of any view back into this file
 * silently re-merges it into the entry chunk.
 */
const HomeView = lazyWithRecovery(() =>
  import('../views/home/HomeView').then((m) => ({ default: m.HomeView })),
)
const InboxView = lazyWithRecovery(() =>
  import('../views/inbox/InboxView').then((m) => ({ default: m.InboxView })),
)
const EntityGraphView = lazyWithRecovery(() =>
  import('../views/entity-graph/EntityGraphView').then((m) => ({ default: m.EntityGraphView })),
)
const PropertyIntelligenceApp = lazyWithRecovery(() =>
  import('../views/deal-intelligence/PropertyIntelligenceApp').then((m) => ({
    default: m.PropertyIntelligenceApp,
  })),
)
const DealIntelligenceInboxRoute = lazyWithRecovery(() =>
  import('../views/deal-intelligence/DealIntelligenceInboxRoute').then((m) => ({
    default: m.DealIntelligenceInboxRoute,
  })),
)
const ConversationView = lazyWithRecovery(() =>
  import('../views/conversation/ConversationView').then((m) => ({ default: m.ConversationView })),
)
/**
 * BUYER-MATCH-MOBILE-LOCK-1 §1/§2 — the production route serves the CANONICAL
 * Buyer Match product.
 *
 * It previously served `BuyerMatchView` -> `BuyerIntelPage`, whose whole
 * dataset was `referenceCommandCenterData`: hardcoded demo buyers and demo
 * properties with synthetic `minutesAgo()` activity, ranked by a match score
 * the page computed itself in a loop. No property subject existed.
 *
 * `BuyerMatchSubjectPage` scopes the real workspace to the operator's property.
 * `BuyerMatchView`/`BuyerIntelPage` and `referenceCommandCenterData` are left in
 * the tree because other reference surfaces import the dataset — they are just
 * no longer the Buyer Match product.
 */
const BuyerMatchSubjectPage = lazyWithRecovery(() =>
  import('../views/buyer-match/BuyerMatchSubjectPage').then((m) => ({ default: m.BuyerMatchSubjectPage })),
)
const QueueView = lazyWithRecovery(() =>
  import('../views/queue/QueueView').then((m) => ({ default: m.QueueView })),
)
const ClosingDeskView = lazyWithRecovery(() =>
  import('../views/closing-desk/ClosingDeskView').then((m) => ({ default: m.ClosingDeskView })),
)
const CampaignsPage = lazyWithRecovery(() =>
  import('../views/campaign-command/CampaignsPage').then((m) => ({ default: m.CampaignsPage })),
)
const EmailCommandCenter = lazyWithRecovery(() =>
  import('../views/email-command/EmailCommandCenter').then((m) => ({
    default: m.EmailCommandCenter,
  })),
)
const WorkflowStudioV2 = lazyWithRecovery(() => import('../views/workflow-studio/v2/WorkflowStudioV2'))
const BrowserApp = lazyWithRecovery(() => import('../modules/browser/BrowserApp'))
const SearchIntelligenceApp = lazyWithRecovery(() => import('../modules/search-intelligence/SearchIntelligenceApp'))
const MarketIntelligenceApp = lazyWithRecovery(() => import('../modules/market-intelligence/MarketIntelligenceApp'))
const IntelligenceCommandApp = lazyWithRecovery(() => import('../modules/intelligence-command/IntelligenceCommandApp'))
const WorkforceApp = lazyWithRecovery(() => import('../modules/workforce/ui/WorkforceApp'))
const CampaignAutopilotView = lazyWithRecovery(() =>
  import('../views/campaign-autopilot/CampaignAutopilotView').then((m) => ({ default: m.CampaignAutopilotView })),
)
const SettingsView = lazyWithRecovery(() =>
  import('../views/settings/SettingsView').then((m) => ({ default: m.SettingsView })),
)

const loadAcquisitionWorkspace = () =>
  import('../domain/acquisition/acquisition.adapter').then((m) => m.loadAcquisitionWorkspace())
const loadQueue = () => import('../views/queue/queue.adapter').then((m) => m.loadQueue())

interface AppRoute<TData> {
  path: string
  title: string
  loader: () => Promise<TData>
  render: (data: TData) => ReactNode
}

export interface ResolvedRoute {
  path: string
  title: string
  loader: () => Promise<unknown>
  render: (data: unknown) => ReactNode
}

const defineRoute = <TData,>(route: AppRoute<TData>): ResolvedRoute => ({
  path: route.path,
  title: route.title,
  loader: route.loader as () => Promise<unknown>,
  render: (data) => route.render(data as TData),
})

const wrapFullscreen = (node: ReactNode, viewId?: string) => (
  <FullscreenAppShell viewId={viewId}>{node}</FullscreenAppShell>
)

const rootRoute = defineRoute<null>({
  path: '/',
  title: 'LeadCommand | Inbox',
  loader: async () => null,
  render: () => <ConversationView />,
})

/**
 * The mobile landing surface. No blocking loader: every module reads its own source
 * and resolves independently, so a slow Queue read never holds the greeting, the
 * focus list or the quick actions behind a boot panel.
 */
const homeRoute = defineRoute<null>({
  path: '/home',
  title: 'LeadCommand | Home',
  loader: async () => null,
  render: () => wrapFullscreen(<HomeView />, 'home'),
})

const inboxRoute = defineRoute<null>({
  path: '/inbox',
  title: 'LeadCommand | Inbox',
  loader: async () => null,
  render: () => <InboxView routeMode="workspace" />,
})

const conversationRoute = defineRoute<null>({
  path: '/conversation',
  title: 'LeadCommand | Conversation',
  loader: async () => null,
  render: () => <ConversationView />,
})

const dealIntelligenceRoute = defineRoute<null>({
  path: '/deal-intelligence',
  title: 'LeadCommand | Deal Intelligence',
  loader: async () => null,
  render: () => <DealIntelligenceInboxRoute />,
})

const propertiesRoute = defineRoute<AcquisitionWorkspaceModel>({
  path: '/properties',
  title: 'LeadCommand | Properties',
  loader: loadAcquisitionWorkspace,
  render: (data) => wrapFullscreen(<PropertyIntelligenceApp data={data} />, 'deal_intelligence'),
})

const compIntelligenceRoute = defineRoute<null>({
  path: '/comp-intelligence',
  title: 'LeadCommand | Comp Intelligence',
  loader: async () => null,
  render: () => <InboxView initialWorkspaceView="comp_intelligence" routeMode="fullscreen" />,
})

const buyerMatchRoute = defineRoute<null>({
  path: '/buyer-match',
  title: 'LeadCommand | Buyer Match',
  // No loader: the subject comes from the property locator / URL, and the
  // canonical candidates are queried for THAT property. The old `loadBuyer`
  // loader hydrated the demo dataset on every visit.
  loader: async () => null,
  render: () => wrapFullscreen(<BuyerMatchSubjectPage />, 'buyer_match'),
})

const queueRoute = defineRoute<QueueModel>({
  path: '/queue',
  title: 'LeadCommand | Queue',
  loader: loadQueue,
  render: (data) => wrapFullscreen(<QueueView data={data} />, 'queue'),
})

const pipelineRoute = defineRoute<null>({
  path: '/pipeline',
  title: 'LeadCommand | Pipeline',
  loader: async () => null,
  render: () => <InboxView initialWorkspaceView="pipeline" routeMode="fullscreen" />,
})

const calendarRoute = defineRoute<null>({
  path: '/calendar',
  title: 'LeadCommand | Calendar',
  loader: async () => null,
  render: () => <InboxView initialWorkspaceView="calendar" routeMode="fullscreen" />,
})

const mapRoute = defineRoute<null>({
  path: '/map',
  title: 'LeadCommand | Map',
  loader: async () => null,
  render: () => <InboxView initialWorkspaceView="command_map" routeMode="fullscreen" />,
})

/**
 * ANALYTICS-MOBILE-LOCK-1 §2 — the production route now serves the CANONICAL
 * analytics workspace.
 *
 * It previously rendered KpiIntelligencePage, which mixed a real performance
 * overview with two entirely FABRICATED datasets held as module constants:
 *
 *   stateData    8 states of invented metrics — TX "sent 12,400 / delivered
 *                11,800 / replies 1,840 / contracts 12 / spend $2,400" — which
 *                fed the USA map
 *   funnelSteps  a 12-step funnel from "Queued 45,200" to "Closed 18" with
 *                invented conversion percentages
 *
 * None of it came from a source. Real send_queue holds 18,091 rows in total,
 * so "Under Contract 42 · Closed 18" described a business that is not there.
 *
 * CORRECTION (2026-09-16): this note previously added "and the
 * contracts/closings authorities do not exist in this database at all". That
 * was wrong. public.closing_cases, closing_milestones, closing_activity_events,
 * buyer_agreements, settlement_records and title_companies all exist and are
 * written by src/lib/domain/closings/*. The earlier recon searched for a
 * `closings` table and concluded from its absence that there was no closing
 * backend — an absent NAME is not an absent CAPABILITY. The funnel numbers were
 * still fabricated; the reason given for it was not.
 *
 * MetricsWarRoom is the canonical surface — one endpoint
 * (/api/cockpit/metrics/war-room) which returns a source_audit naming the
 * table and column behind every metric — and it was only reachable from
 * inside the Inbox, so the dock never led to it. Same defect and same fix as
 * the Buyer Match route.
 *
 * KpiIntelligencePage is deliberately NOT deleted: the USA map component and
 * its performance-intelligence reads are useful reference. It is simply no
 * longer the production Analytics surface.
 */
const analyticsRoute = defineRoute<null>({
  path: '/analytics',
  title: 'LeadCommand | Analytics',
  loader: async () => null,
  render: () => <InboxView initialWorkspaceView="metrics" routeMode="fullscreen" />,
})

const closingDeskRoute = defineRoute<null>({
  path: '/closing-desk',
  title: 'LeadCommand | Closing Desk',
  loader: async () => null,
  render: () => wrapFullscreen(<ClosingDeskView />, 'closing_desk'),
})

const campaignCommandRoute = defineRoute<null>({
  path: '/campaign-command',
  title: 'LeadCommand | Campaign Command',
  loader: async () => null,
  render: () => wrapFullscreen(<CampaignsPage />, 'campaigns'),
})

const emailCommandRoute = defineRoute<null>({
  path: '/email-command',
  title: 'LeadCommand | Email Command',
  loader: async () => null,
  render: () => wrapFullscreen(<EmailCommandCenter paneWidth="100" />, 'email'),
})

const workflowStudioRoute = defineRoute<null>({
  path: '/workflow-studio',
  title: 'LeadCommand | Workflow Studio',
  loader: async () => null,
  render: () => wrapFullscreen(<WorkflowStudioV2 />, 'workflow_studio'),
})

/** Search Intelligence OS — cross-brand search workspace (desktop only; the app says so on a phone). */
const searchIntelligenceRoute = defineRoute<null>({
  path: '/search-intelligence',
  title: 'LeadCommand | Search Intelligence',
  loader: async () => null,
  render: () => <SearchIntelligenceApp />,
})

/** Browser 1.0 — contextual research (desktop only; the app says so on a phone). */
const browserRoute = defineRoute<null>({
  path: '/browser',
  title: 'LeadCommand | Browser',
  loader: async () => null,
  render: () => <BrowserApp />,
})

/** Market Intelligence V1 — geographic intelligence, rankings, screener (desktop only; the app says so on a phone). */
const marketIntelligenceRoute = defineRoute<null>({
  path: '/market-intelligence',
  title: 'LeadCommand | Market Intelligence',
  loader: async () => null,
  render: () => <MarketIntelligenceApp />,
})

/** Intelligence Command 8.5.17 — the full-screen intelligence workspace (desktop only; real agent planes only). */
const intelligenceCommandRoute = defineRoute<null>({
  path: '/intelligence-command',
  title: 'LeadCommand | Intelligence Command',
  loader: async () => null,
  render: () => <IntelligenceCommandApp />,
})

/** Workforce Phase A — the AI organization: COO conversation, org, missions, work, authority (desktop only). */
const workforceRoute = defineRoute<null>({
  path: '/workforce',
  title: 'LeadCommand | Workforce',
  loader: async () => null,
  render: () => <WorkforceApp />,
})

/** Campaign autopilot: the owner's standing campaign policy (one phone-friendly screen; owner-only on the server). */
const campaignAutopilotRoute = defineRoute<null>({
  path: '/campaign-autopilot',
  title: 'LeadCommand | Campaign Autopilot',
  loader: async () => null,
  render: () => wrapFullscreen(<CampaignAutopilotView />, 'campaign-autopilot'),
})

/** The desktop's Settings page (the phone keeps its settings sheet). */
const settingsRoute = defineRoute<null>({
  path: '/settings',
  title: 'LeadCommand | Settings',
  loader: async () => null,
  render: () => <SettingsView />,
})

// DEV-ONLY: standalone Comp Intelligence V4 harness for deterministic, real-data
// review of any property by id/theme/pane. Never registered in production builds.
const CompIntelligenceV4Harness = lazyWithRecovery(
  () => import('../views/comp-intelligence-v4/CompIntelligenceV4Harness'),
)
const devCompIntelligenceV4Route = defineRoute<null>({
  path: '/dev/comp-v4',
  title: 'LeadCommand | Comp Intelligence V4 (dev)',
  loader: async () => null,
  render: () => (
    <Suspense fallback={null}>
      <CompIntelligenceV4Harness />
    </Suspense>
  ),
})

const BuyerMatchV4Harness = lazyWithRecovery(
  () => import('../modules/inbox/buyer-match-v4/BuyerMatchV4Harness'),
)
const devBuyerMatchV4Route = defineRoute<null>({
  path: '/dev/buyer-match-v4',
  title: 'LeadCommand | Buyer Match V4 (dev)',
  loader: async () => null,
  render: () => (
    <Suspense fallback={null}>
      <BuyerMatchV4Harness />
    </Suspense>
  ),
})

// DEV-ONLY: the Experience System reference surface — every shared primitive
// and state on sample data. Never registered in production builds.
const ExperienceShowcase = lazyWithRecovery(() => import('../views/dev/ExperienceShowcase'))
const devExperienceRoute = defineRoute<null>({
  path: '/dev/experience',
  title: 'LeadCommand | Experience System (dev)',
  loader: async () => null,
  render: () => (
    <Suspense fallback={null}>
      <ExperienceShowcase />
    </Suspense>
  ),
})

const entityGraphRoute = defineRoute<null>({
  path: '/entity-graph',
  title: 'LeadCommand | Entity Graph',
  loader: async () => null,
  render: () => <EntityGraphView />,
})

const entityGraphPropertyRoute = defineRoute<null>({
  path: '/entity-graph/property/:property_id',
  title: 'LeadCommand | Entity Graph',
  loader: async () => null,
  render: () => <EntityGraphView />,
})

const entityGraphOwnerRoute = defineRoute<null>({
  path: '/entity-graph/owner/:master_owner_id',
  title: 'LeadCommand | Entity Graph',
  loader: async () => null,
  render: () => <EntityGraphView />,
})

const entityGraphProspectRoute = defineRoute<null>({
  path: '/entity-graph/prospect/:prospect_id',
  title: 'LeadCommand | Entity Graph',
  loader: async () => null,
  render: () => <EntityGraphView />,
})

const entityGraphContactRoute = defineRoute<null>({
  path: '/entity-graph/contact/:type/:id',
  title: 'LeadCommand | Entity Graph',
  loader: async () => null,
  render: () => <EntityGraphView />,
})

const entityGraphOrganizationRoute = defineRoute<null>({
  path: '/entity-graph/organization/:id',
  title: 'LeadCommand | Entity Graph',
  loader: async () => null,
  render: () => <EntityGraphView />,
})

const entityGraphMarketRoute = defineRoute<null>({
  path: '/entity-graph/market/:market_key',
  title: 'LeadCommand | Entity Graph',
  loader: async () => null,
  render: () => <EntityGraphView />,
})

const entityGraphZipRoute = defineRoute<null>({
  path: '/entity-graph/zip/:zip',
  title: 'LeadCommand | Entity Graph',
  loader: async () => null,
  render: () => <EntityGraphView />,
})

const routes = [
  rootRoute,
  homeRoute,
  inboxRoute,
  conversationRoute,
  dealIntelligenceRoute,
  propertiesRoute,
  compIntelligenceRoute,
  buyerMatchRoute,
  queueRoute,
  pipelineRoute,
  calendarRoute,
  mapRoute,
  analyticsRoute,
  closingDeskRoute,
  campaignCommandRoute,
  campaignAutopilotRoute,
  emailCommandRoute,
  workflowStudioRoute,
  browserRoute,
  marketIntelligenceRoute,
  intelligenceCommandRoute,
  workforceRoute,
  searchIntelligenceRoute,
  settingsRoute,
  entityGraphRoute,
  entityGraphPropertyRoute,
  entityGraphOwnerRoute,
  entityGraphProspectRoute,
  entityGraphContactRoute,
  entityGraphOrganizationRoute,
  entityGraphMarketRoute,
  entityGraphZipRoute,
  ...(import.meta.env.DEV ? [devCompIntelligenceV4Route, devBuyerMatchV4Route, devExperienceRoute] : []),
]

const normalizePath = (path: string) => {
  if (!path || path === '/') return '/'
  return path.endsWith('/') ? path.slice(0, -1) : path
}

/** Always return the same route identity so deep-link selection never remounts the shell. */
const matchEntityGraphRoute = (path: string) => {
  if (path === '/entity-graph' || path.startsWith('/entity-graph/')) {
    return entityGraphRoute
  }
  return null
}

export const resolveRoute = (path: string) => {
  const normalizedPath = normalizePath(path)
  const entityGraphMatch = matchEntityGraphRoute(normalizedPath)
  if (entityGraphMatch) return entityGraphMatch
  // ONE alias table, in the canonical registry. routes.tsx and CommandCenterApp each
  // carried a copy and they had already drifted.
  //
  // '/' is excluded deliberately: the registry's canonicaliser maps it to /inbox (that
  // is the right default for a command-palette result with no route), but this table
  // has a real rootRoute and folding '/' into /inbox here would change which component
  // renders at the root.
  const canonicalPath = normalizedPath === '/' ? '/' : canonicalizeRoutePath(normalizedPath)

  return routes.find((route) => route.path === canonicalPath) ?? inboxRoute
}
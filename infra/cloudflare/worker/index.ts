/**
 * Lead Command front door. SOURCE ONLY -- not deployed.
 *
 *   /        -> dashboard static assets (SPA fallback)
 *   /api/*   -> apps/api Container
 *   cron     -> scheduled() invokes the API over the SAME authenticated
 *               contract an external caller would use
 */

import { Container, getContainer } from "@cloudflare/containers";

export class ApiContainer extends Container<Env> {
  defaultPort = 3000;
  sleepAfter = "10m";

  // Needs outbound internet for Postgres/Supabase.
  enableInternet = true;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    // EXPLICIT ALLOWLIST. Never spread `...env` here.
    //
    // Absence of credentials IS the staging containment boundary, so the
    // container must only ever receive variables named here. A blanket spread
    // would silently forward any future Worker secret -- TextGrid, SMTP --
    // and quietly make staging send-capable.
    //
    // Specifically NOT forwarded, and not to be added without an explicit
    // decision: TEXTGRID_*, SMTP_*, BREVO_*, *_WEBHOOK_SECRET,
    // QUEUE_ENGINE_SHARED_SECRET, SCOPED_CANARY_EXECUTION_SECRET, OPENAI_KEY.
    //
    // Every forward below is CONDITIONAL on the Worker actually holding the
    // secret, so staging (which holds far fewer) receives only what it has.
    //
    // Note: /api/internal/inbox/send-now NO LONGER bypasses the queue emergency
    // stop. It now goes through the same canonical runtime send authority as
    // normal queue execution (emergency stop + queue_processor_mode +
    // queue_execution_mode, fail-closed), so containment no longer rests solely
    // on withholding TEXTGRID_* and INTERNAL_API_SECRET. Those remain withheld
    // as defence in depth, not as the only guard.
    this.envVars = {
      NODE_ENV: "production",
      // Must be postgres. The durability layer throws rather than falling back
      // to in-process state under NODE_ENV=production.
      RUNTIME_STATE_BACKEND: "postgres",
      DEPLOYMENT_ENV: env.DEPLOYMENT_ENV ?? "staging",
      DEPLOYMENT_PROVIDER: "cloudflare",
      DEPLOYMENT_PROJECT: "rei-automation-api",

      // Default-deny. Only an explicit "true" in Worker vars enables these, so
      // a missing/typo'd value fails closed rather than open.
      ENABLE_LIVE_SENDING: env.ENABLE_LIVE_SENDING === "true" ? "true" : "false",
      AUTOMATION_LIVE_SENDS_ENABLED:
        env.AUTOMATION_LIVE_SENDS_ENABLED === "true" ? "true" : "false",
      WORKFLOW_LIVE_SENDS_ENABLED:
        env.WORKFLOW_LIVE_SENDS_ENABLED === "true" ? "true" : "false",
      // Workflow orchestrator (2026-09-29). Runs nothing unless this is "true"
      // AND system_control.workflow_orchestrator_enabled='true'.
      WORKFLOW_ORCHESTRATOR_ENABLED:
        env.WORKFLOW_ORCHESTRATOR_ENABLED === "true" ? "true" : "false",
      // Intelligence Core 8.0 observation journal (2026-10-02). The env CEILING:
      // the decision-journal / corrections hooks do nothing unless this is
      // "true" AND system_control.intelligence_logging_enabled is on. It writes
      // only to the `intelligence` schema; it never sends or changes a decision.
      INTELLIGENCE_LOGGING_ENABLED:
        env.INTELLIGENCE_LOGGING_ENABLED === "true" ? "true" : "false",
      // Signal Center evaluator (Platform 7.0). Evaluates nothing unless this is
      // "true" AND system_control.signal_center_enabled='true'. Default OFF.
      SIGNAL_CENTER_ENABLED:
        env.SIGNAL_CENTER_ENABLED === "true" ? "true" : "false",
      // Canonical scoring backfill (acquisition engine over every property).
      // Scores nothing unless this is "true" AND system_control
      // acquisition_scoring_backfill.status='running'. Default OFF.
      ACQUISITION_SCORING_BACKFILL_ENABLED:
        env.ACQUISITION_SCORING_BACKFILL_ENABLED === "true" ? "true" : "false",
      // Entity Graph property facts (RC 8.5.5). The refresh writes only
      // public.eg_property_facts + eg_refresh_log; default OFF. Table reads
      // default ON (the API reads the table only once eg_refresh_log has an ok
      // run); "off" is the kill switch back to the live computation.
      EG_FACTS_REFRESH_ENABLED:
        env.EG_FACTS_REFRESH_ENABLED === "true" ? "true" : "false",
      EG_FACTS_TABLE_READS:
        env.EG_FACTS_TABLE_READS === "off" ? "off" : "on",
      // Entity Graph Overview snapshot ceiling (RC 8.5.9). Default unset: the
      // route answers ok:false + skipped unless this is exactly "true".
      ...(env.EG_OVERVIEW_SNAPSHOT_ENABLED
        ? { EG_OVERVIEW_SNAPSHOT_ENABLED: env.EG_OVERVIEW_SNAPSHOT_ENABLED }
        : {}),

      ...(env.DEPLOYMENT_ID ? { DEPLOYMENT_ID: env.DEPLOYMENT_ID } : {}),
      ...(env.DEPLOY_GIT_SHA ? { DEPLOY_GIT_SHA: env.DEPLOY_GIT_SHA } : {}),
      ...(env.SUPABASE_URL ? { SUPABASE_URL: env.SUPABASE_URL } : {}),
      ...(env.SUPABASE_SERVICE_ROLE_KEY
        ? { SUPABASE_SERVICE_ROLE_KEY: env.SUPABASE_SERVICE_ROLE_KEY }
        : {}),
      ...(env.APP_BASE_URL ? { APP_BASE_URL: env.APP_BASE_URL } : {}),

      // Core commissioning additions. Non-provider: none of these can emit
      // outbound traffic on their own.
      //   SUPABASE_DB_URL     - direct pg pool, used only by the map-filter modules
      //   OPS_DASHBOARD_SECRET- gates cockpit READ routes
      //   INTERNAL_API_SECRET - gates /api/internal/* authentication
      //
      // STILL WITHHELD, deliberately: TEXTGRID_* (SMS transport),
      // QUEUE_ENGINE_SHARED_SECRET, SCOPED_CANARY_EXECUTION_SECRET.
      // Note INTERNAL_API_SECRET alone does NOT make the box send-capable:
      // inbox/send-now still needs TEXTGRID_* to reach a transport, and
      // sendTextgridSMS throws without credentials before any network call.
      //
      // CRON_SECRET IS NOW FORWARDED, and it has to be. scheduled() signs its
      // request with `Authorization: Bearer ${env.CRON_SECRET}`, but the API
      // that VERIFIES that header runs inside the container. With the secret
      // withheld, cron-auth saw no configured secret and -- correctly, because
      // it fails closed in production -- rejected every scheduled call with 500
      // missing_cron_secret. Signing without forwarding cannot work.
      //
      // This does NOT widen the blast radius. The secret only lets the
      // container VERIFY a caller; it grants no outbound capability, and the
      // job registry still decides what may be invoked. Forwarding is
      // conditional, so staging -- which has no CRON_SECRET -- receives
      // nothing and its containment is unchanged.
      ...(env.CRON_SECRET ? { CRON_SECRET: env.CRON_SECRET } : {}),
      // The dedicated owner-release signing key (apps/api/src/lib/domain/queue/
      // owner-release-signature.js). Without it the container derives a key from
      // CRON_SECRET; with it, owner releases are signed and verified with a key
      // used for nothing else. Verify-only inside the container: it grants no
      // outbound capability. Conditional, like CRON_SECRET.
      ...(env.QUEUE_OWNER_RELEASE_SECRET
        ? { QUEUE_OWNER_RELEASE_SECRET: env.QUEUE_OWNER_RELEASE_SECRET }
        : {}),
      // AGNTEI supervisor heartbeat key (launch condition 7): the API verifies
      // each beat's HMAC with it. Verify-only: it grants no outbound capability;
      // without it every automated send refuses (supervisor_heartbeat_failing,
      // heartbeat_key_missing). Conditional, like the secret above.
      ...(env.AGNTEI_SUPERVISOR_HEARTBEAT_KEY
        ? { AGNTEI_SUPERVISOR_HEARTBEAT_KEY: env.AGNTEI_SUPERVISOR_HEARTBEAT_KEY }
        : {}),
      ...(env.SUPABASE_DB_URL ? { SUPABASE_DB_URL: env.SUPABASE_DB_URL } : {}),
      ...(env.OPS_DASHBOARD_SECRET
        ? { OPS_DASHBOARD_SECRET: env.OPS_DASHBOARD_SECRET }
        : {}),
      ...(env.INTERNAL_API_SECRET
        ? { INTERNAL_API_SECRET: env.INTERNAL_API_SECRET }
        : {}),

      // Inbound webhook SIGNATURE VERIFICATION only. This is a verifier, not a
      // transport: it lets the container reject forged inbound callbacks. It
      // cannot originate anything. TEXTGRID_ACCOUNT_SID / TEXTGRID_AUTH_TOKEN
      // remain withheld, so sendTextgridSMS still throws before any network
      // call and SMS stays physically impossible.
      ...(env.TEXTGRID_WEBHOOK_SECRET
        ? { TEXTGRID_WEBHOOK_SECRET: env.TEXTGRID_WEBHOOK_SECRET }
        : {}),

      // OUTBOUND SMS TRANSPORT. From here the container CAN send.
      //
      // Automated sending stays blocked by four independent controls:
      //   1. queue_emergency_stop_active = true   (DB)
      //   2. queue_processor_mode        = off    (DB)
      //   3. queue_execution_mode        = scoped_canary_only (DB)
      //   4. ENABLE_LIVE_SENDING/AUTOMATION_/WORKFLOW_ = false (env, default-deny)
      //
      // The one registered schedule does not weaken this. It maps to a single
      // delivery-outcome reconciler that cannot write a claimable queue row,
      // and no queue runner, campaign feed or autopilot job is registered for
      // any environment. See CRON_JOBS_BY_ENV.
      //
      // FORMER EXCEPTION, NOW CLOSED: /api/internal/inbox/send-now used to
      // evaluate the runtime brake with failClosed:false and proceed anyway,
      // recording the blocked verdict as metadata. It now goes through the same
      // canonical runtime send authority as normal queue execution. An internal
      // secret authenticates a caller; it does not confer send authority.
      ...(env.TEXTGRID_ACCOUNT_SID
        ? { TEXTGRID_ACCOUNT_SID: env.TEXTGRID_ACCOUNT_SID }
        : {}),
      ...(env.TEXTGRID_AUTH_TOKEN
        ? { TEXTGRID_AUTH_TOKEN: env.TEXTGRID_AUTH_TOKEN }
        : {}),
      // NOT a secret. The canonical origin for privileged server-to-server
      // calls, kept separate from APP_BASE_URL on purpose: APP_BASE_URL also
      // drives webhook canonicalization and emailed links, and when it pointed
      // at the stale Vercel deployment those internal calls carried
      // INTERNAL_API_SECRET and CRON_SECRET there. The app fails closed if this
      // is absent in production rather than falling back to a generic URL.
      ...(env.INTERNAL_API_BASE_URL
        ? { INTERNAL_API_BASE_URL: env.INTERNAL_API_BASE_URL }
        : {}),
      // NOT a secret. The exact public origin TextGrid POSTs callbacks to, used
      // as signature material. Separate from APP_BASE_URL because that value
      // also drives emailed links and operator alerts, and a change made for a
      // link would otherwise silently break every callback.
      ...(env.TEXTGRID_WEBHOOK_PUBLIC_BASE_URL
        ? { TEXTGRID_WEBHOOK_PUBLIC_BASE_URL: env.TEXTGRID_WEBHOOK_PUBLIC_BASE_URL }
        : {}),
      // SCOPED CANARY EXECUTION AUTHORITY -- forwarded deliberately, §11 Slice 4G.
      //
      // This gates ONLY the scoped-canary lane on /api/internal/queue/run, which
      // is itself bounded to one canary_run_id, one campaign, an explicit
      // queue-row manifest and max_rows, with single-use consumption enforced
      // atomically in queue_atomic_claim_send_row. It grants no broad send
      // capability: queue_execution_mode must still be scoped_canary_only,
      // campaign_mode stays paused, queue_processor_mode stays off, and the
      // emergency brake still applies.
      //
      // Note this was never a complete fence on its own: resolveScopedCanarySecret
      // already falls back to QUEUE_ENGINE_SHARED_SECRET and then to the
      // `queue_engine_shared_secret` row in system_control, which IS populated.
      // Forwarding an explicit value makes the authority deterministic rather
      // than resolved from a database row.
      // Web push (RFC 8292). Without these the API reports push as not configured
      // and no phone can subscribe; the private key never leaves the container.
      ...(env.VAPID_PUBLIC_KEY ? { VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY } : {}),
      ...(env.VAPID_PRIVATE_KEY ? { VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY } : {}),
      ...(env.VAPID_SUBJECT ? { VAPID_SUBJECT: env.VAPID_SUBJECT } : {}),
      ...(env.SCOPED_CANARY_EXECUTION_SECRET
        ? { SCOPED_CANARY_EXECUTION_SECRET: env.SCOPED_CANARY_EXECUTION_SECRET }
        : {}),
      // Command Wall display tokens: stored only as HMAC-SHA256(pepper, token)
      // (wall-crypto.js). Absent => plain SHA-256. Conditional; default unset.
      ...(env.COMMAND_WALL_TOKEN_PEPPER
        ? { COMMAND_WALL_TOKEN_PEPPER: env.COMMAND_WALL_TOKEN_PEPPER }
        : {}),

      // EMAIL TRANSPORT (Brevo) -- forwarded by explicit operator decision
      // 2026-09-29 ("Brevo" as the one email transport, brand domains).
      // Conditional like everything above: staging holds none of these.
      // Sending still requires ALL of: EMAIL_SEND_ENABLED=true here (default
      // deny), system_control.email_enabled='true' (operator kill switch), an
      // active email_senders row, and the per-message send-safety gates.
      // The two secrets are verifiers only (webhook + inbound authenticity).
      EMAIL_SEND_ENABLED: env.EMAIL_SEND_ENABLED === "true" ? "true" : "false",
      ...(env.BREVO_API_KEY ? { BREVO_API_KEY: env.BREVO_API_KEY } : {}),
      ...(env.BREVO_REIVESTI_API_KEY ? { BREVO_REIVESTI_API_KEY: env.BREVO_REIVESTI_API_KEY } : {}),
      ...(env.BREVO_PROMINENT_API_KEY ? { BREVO_PROMINENT_API_KEY: env.BREVO_PROMINENT_API_KEY } : {}),
      ...(env.BREVO_EVERLINE_API_KEY ? { BREVO_EVERLINE_API_KEY: env.BREVO_EVERLINE_API_KEY } : {}),
      ...(env.BREVO_WEBHOOK_SECRET ? { BREVO_WEBHOOK_SECRET: env.BREVO_WEBHOOK_SECRET } : {}),
      ...(env.EMAIL_INBOUND_SECRET ? { EMAIL_INBOUND_SECRET: env.EMAIL_INBOUND_SECRET } : {}),
      ...(env.EMAIL_INBOUND_DOMAIN ? { EMAIL_INBOUND_DOMAIN: env.EMAIL_INBOUND_DOMAIN } : {}),
      // READ-ONLY AI AGENT (owner GO 2026-10-10). The API re-checks the operator
      // allowlist itself (it never trusts this Worker alone), so the list is
      // forwarded; the agent additionally requires AGENT_ALLOWED_USER_IDS.
      ...(env.OPS_ALLOWED_USER_IDS ? { OPS_ALLOWED_USER_IDS: env.OPS_ALLOWED_USER_IDS } : {}),
      ...agentEnvVars(env),
    };
  }
}

/**
 * The agent's EXACT container allowlist (reviewed; never a pattern or a spread).
 * Each is forwarded only when the Worker holds it. Absent => the API fails
 * closed: AGENT_ENABLED unset => every agent route 404; spend caps unset => $0;
 * AGENT_DATABASE_URL unset => no store => no run; AGENT_ANTHROPIC_API_KEY unset
 * => no model call. AGENT_ANTHROPIC_API_KEY is a dedicated name so no other code
 * path that reads ANTHROPIC_API_KEY ever receives a key.
 */
const AGENT_FORWARDED_VARS = [
  "AGENT_ENABLED",
  "AGENT_LIVE_ROUTES",
  "AGENT_LIVE_PRODUCTION_PILOT",
  "AGENT_STORE",
  "AGENT_MAX_MODE",
  "AGENT_RESEARCH_ENABLED",
  "AGENT_ALLOWED_USER_IDS",
  "AGENT_DATABASE_URL",
  "AGENT_DATABASE_CA_PEM",
  "AGENT_SUPABASE_JWT_SECRET",
  "AGENT_ANTHROPIC_API_KEY",
  "AGENT_SPEND_GLOBAL_DAILY_USD",
  "AGENT_SPEND_USER_DAILY_USD",
  "AGENT_SPEND_CYCLE_USD",
  "AGENT_MODEL_DEFAULT_CANDIDATES",
  "AGENT_MODEL_ESCALATION_CANDIDATES",
  "AGENT_RATE_MUTATIONS_PER_MIN",
  "AGENT_RATE_READS_PER_MIN",
  "AGENT_USER_DAILY_RUNS",
  // R2 persistent runtime ceiling (default off): the tick route is inert without it.
  "AGENT_RUNTIME_ENABLED",
  // Action Gateway executor ceiling (born off): registers the action_gateway.execute kind (agntei agent texts
  // and the other gateway actions) in the runtime tick. Necessary, never sufficient: the DB gates
  // agent.runtime_limits (runtime_enabled, emergency_stop, kind_limits), system_control ai_agent_text_enabled
  // and the gateway's grant tiers still decide whether anything is claimed or sent.
  "LC_ACTION_GATEWAY_EXECUTION",
  // PACKAGE A research runtime (hotfix/research-runtime; each default off, all SEND-INCAPABLE): register the
  // property.research / valuation.refresh (dry run) / operations handlers. The DB (agent.runtime_limits
  // kind_limits, runtime_enabled, emergency_stop) still decides whether any of them is claimed.
  "PROPERTY_RESEARCH_ENABLED",
  "VALUATION_REFRESH_ENABLED",
  "AGENT_OPERATIONS_ENABLED",
  // the bounded web step of property.research + its paid-call gate (default deny; ceiling in USD)
  "AGENT_WEB_RESEARCH_ENABLED",
  "RESEARCH_PAID_CALLS_APPROVED",
  "RESEARCH_PAID_APPROVAL_REF",
  "RESEARCH_PAID_CEILING_USD",
  // DELIBERATELY NOT FORWARDED (so the container can never see them): VALUATION_REFRESH_WRITE_ENABLED
  // (valuation write mode), AGENT_MISSIONS_ENABLED, AI_CONVERSATION_SHADOW_ENABLED, LC_FOLLOWUP_EXECUTION,
  // OPS_SUPERVISOR_AUTO_RECOVERY, AGENT_RUNTIME_TICK_CONCURRENT.
] as const;


function agentEnvVars(env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of AGENT_FORWARDED_VARS) {
    const value = env[name];
    if (typeof value === "string" && value !== "") out[name] = value;
  }
  return out;
}

/**
 * Edge kill switch. The container reads its env only at start, so flipping
 * AGENT_ENABLED there needs a restart; this check runs on EVERY request in the
 * Worker (a `wrangler secret put` publishes a new Worker version at once), so
 * AGENT_ENABLED != "1" makes every agent route 404 immediately, before auth
 * and before the container sees the request.
 */
const isAgentPath = (pathname: string) => pathname === "/api/cockpit/agent" || pathname.startsWith("/api/cockpit/agent/");

interface Env {
  ASSETS: Fetcher;
  API_CONTAINER: DurableObjectNamespace<ApiContainer>;
  CRON_SECRET?: string;
  /** Dedicated owner-release signing key, forwarded to the container (see envVars). */
  QUEUE_OWNER_RELEASE_SECRET?: string;
  /** AGNTEI supervisor heartbeat HMAC key (verify-only), forwarded to the container (see envVars). */
  AGNTEI_SUPERVISOR_HEARTBEAT_KEY?: string;
  /** Master switch. Necessary but NOT sufficient: each job also needs its own flag. */
  CRON_ENABLED?: string;
  /** Per-job authority. Absent => "false" => that job does not run. */
  CRON_SELLER_STATE_RECONCILE_ENABLED?: string;
  CRON_DELIVERY_RECONCILE_ENABLED?: string;
  /** R2 agent runtime tick (send-incapable, "*\/1" lane). Absent => "false". */
  CRON_AGENT_RUNTIME_ENABLED?: string;
  // Commissioning credentials. Deliberately a SHORT list -- see ApiContainer.
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  SUPABASE_DB_URL?: string;
  OPS_DASHBOARD_SECRET?: string;
  /**
   * Comma-separated Supabase user IDs authorized for operator access.
   * Unset => nobody is authorized. See handleBrowserApi.
   */
  OPS_ALLOWED_USER_IDS?: string;
  INTERNAL_API_SECRET?: string;
  TEXTGRID_WEBHOOK_SECRET?: string;
  TEXTGRID_ACCOUNT_SID?: string;
  TEXTGRID_AUTH_TOKEN?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  APP_BASE_URL?: string;
  INTERNAL_API_BASE_URL?: string;
  TEXTGRID_WEBHOOK_PUBLIC_BASE_URL?: string;
  SCOPED_CANARY_EXECUTION_SECRET?: string;
  /** Command Wall display-token pepper (secret). Unset => tokens hashed with plain SHA-256. */
  COMMAND_WALL_TOKEN_PEPPER?: string;
  DEPLOYMENT_ENV?: string;
  DEPLOYMENT_ID?: string;
  DEPLOY_GIT_SHA?: string;
  // Outbound enablement. Absent => "false". Flipping these is a deliberate
  // commissioning act performed in the dashboard, never a code change.
  ENABLE_LIVE_SENDING?: string;
  AUTOMATION_LIVE_SENDS_ENABLED?: string;
  WORKFLOW_LIVE_SENDS_ENABLED?: string;
  WORKFLOW_ORCHESTRATOR_ENABLED?: string;
  // IC8 observation journal env ceiling (default-deny).
  INTELLIGENCE_LOGGING_ENABLED?: string;
  /** Signal Center ceiling (container env). Absent => "false". */
  SIGNAL_CENTER_ENABLED?: string;
  /** Scoring backfill ceiling (container env). Absent => "false". */
  ACQUISITION_SCORING_BACKFILL_ENABLED?: string;
  /** Entity Graph facts refresh ceiling (container env). Absent => "false". */
  EG_FACTS_REFRESH_ENABLED?: string;
  /** Entity Graph facts table reads. Absent => "on"; "off" = live computation. */
  EG_FACTS_TABLE_READS?: string;
  /** Entity Graph Overview snapshot ceiling (container env). Absent => the route skips. */
  EG_OVERVIEW_SNAPSHOT_ENABLED?: string;
  // Email (Brevo transport + inbound verification).
  EMAIL_SEND_ENABLED?: string;
  BREVO_API_KEY?: string;
  BREVO_REIVESTI_API_KEY?: string;
  BREVO_PROMINENT_API_KEY?: string;
  BREVO_EVERLINE_API_KEY?: string;
  BREVO_WEBHOOK_SECRET?: string;
  EMAIL_INBOUND_SECRET?: string;
  EMAIL_INBOUND_DOMAIN?: string;
  // Read-only AI agent (see AGENT_FORWARDED_VARS). Secrets: AGENT_DATABASE_URL,
  // AGENT_DATABASE_CA_PEM, AGENT_SUPABASE_JWT_SECRET, AGENT_ANTHROPIC_API_KEY.
  AGENT_ENABLED?: string;
  AGENT_LIVE_ROUTES?: string;
  AGENT_LIVE_PRODUCTION_PILOT?: string;
  AGENT_STORE?: string;
  AGENT_MAX_MODE?: string;
  AGENT_RESEARCH_ENABLED?: string;
  AGENT_ALLOWED_USER_IDS?: string;
  AGENT_DATABASE_URL?: string;
  AGENT_DATABASE_CA_PEM?: string;
  AGENT_SUPABASE_JWT_SECRET?: string;
  AGENT_ANTHROPIC_API_KEY?: string;
  AGENT_SPEND_GLOBAL_DAILY_USD?: string;
  AGENT_SPEND_USER_DAILY_USD?: string;
  AGENT_SPEND_CYCLE_USD?: string;
  AGENT_MODEL_DEFAULT_CANDIDATES?: string;
  AGENT_MODEL_ESCALATION_CANDIDATES?: string;
  AGENT_RATE_MUTATIONS_PER_MIN?: string;
  AGENT_RATE_READS_PER_MIN?: string;
  AGENT_USER_DAILY_RUNS?: string;
  AGENT_RUNTIME_ENABLED?: string;
  LC_ACTION_GATEWAY_EXECUTION?: string;
  PROPERTY_RESEARCH_ENABLED?: string;
  VALUATION_REFRESH_ENABLED?: string;
  AGENT_OPERATIONS_ENABLED?: string;
  AGENT_WEB_RESEARCH_ENABLED?: string;
  RESEARCH_PAID_CALLS_APPROVED?: string;
  RESEARCH_PAID_APPROVAL_REF?: string;
  RESEARCH_PAID_CEILING_USD?: string;
}

async function forwardToApi(request: Request, env: Env): Promise<Response> {
  // Single named instance: the conservative first topology. Raising instance
  // count is gated on docs/cloudflare/topology-contract.md.
  return getContainer(env.API_CONTAINER, "api-singleton").fetch(request);
}

/**
 * THE BROWSER-FACING API SURFACE.
 *
 * These prefixes are the ones the dashboard calls, and the ones the container
 * gates on OPS_DASHBOARD_SECRET. Everything else under /api/ -- provider
 * webhooks, /api/version, the internal server-to-server lanes authenticated by
 * INTERNAL_API_SECRET, and the cron lane authenticated by CRON_SECRET -- has
 * its own authority and is deliberately NOT routed through the session gate.
 */
const BROWSER_API_PREFIXES = [
  "/api/cockpit/",
  "/api/internal/dashboard/",
  "/api/intel/",
  "/api/internal/offers/",
] as const;

const isBrowserApiPath = (pathname: string) =>
  BROWSER_API_PREFIXES.some((prefix) => pathname.startsWith(prefix));

const jsonError = (status: number, error: string, message: string) =>
  new Response(JSON.stringify({ ok: false, errorType: "auth_error", error, message }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

/*
 * Validated-token cache. /auth/v1/user is a network hop, and the dashboard
 * issues many calls per screen, so verifying every one would add that hop to
 * every request. Keyed by a SHA-256 of the token so no raw credential is held
 * in worker memory as a map key, and deliberately short: this caches "this
 * token was good recently", never an authorization decision.
 */
const tokenCache = new Map<string, { userId: string; expiresAt: number }>();
const TOKEN_CACHE_MS = 60_000;
const TOKEN_CACHE_MAX = 500;

async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Validates a Supabase access token against the project's own auth service.
 *
 * Deliberately NOT a local signature check: this project issues HS256 tokens
 * and publishes no JWKS, so verifying in-worker would mean provisioning the
 * Supabase JWT secret as a second credential. Asking the existing auth system
 * whether the token is good needs no new secret and cannot drift from it.
 */
async function resolveUser(token: string, env: Env): Promise<string | null> {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return null;

  const key = await hashToken(token);
  const hit = tokenCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.userId;

  let response: Response;
  try {
    response = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
      headers: { Authorization: `Bearer ${token}`, apikey: env.SUPABASE_SERVICE_ROLE_KEY },
    });
  } catch {
    // Auth service unreachable => deny. Failing open here would hand out the
    // privileged credential precisely when we cannot check anything.
    return null;
  }
  if (!response.ok) return null;

  const user = (await response.json().catch(() => null)) as { id?: string } | null;
  if (!user?.id) return null;

  if (tokenCache.size >= TOKEN_CACHE_MAX) tokenCache.clear();
  tokenCache.set(key, { userId: user.id, expiresAt: Date.now() + TOKEN_CACHE_MS });
  return user.id;
}

/**
 * THE TRUST BOUNDARY.
 *
 * The privileged OPS_DASHBOARD_SECRET used to be inlined into the public
 * browser bundle by Vite, which made it readable by anyone who loaded the site
 * and therefore made every cockpit route world-readable. It now lives only
 * here. The browser authenticates as a USER; this worker verifies that session
 * and attaches the backend credential on the way through.
 *
 * Two halves, and both are required:
 *   1. STRIP whatever the caller sent. The old secret is disclosed, so an
 *      inbound x-ops-dashboard-secret is worthless as evidence and must never
 *      be forwarded -- otherwise anyone replaying the leaked value would still
 *      be let through, and rotation would be the only thing standing in the way.
 *   2. ATTACH the real credential only after a session checks out.
 */
async function handleBrowserApi(request: Request, env: Env): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.delete("x-ops-dashboard-secret");
  headers.delete("x-internal-api-secret");

  // CORS preflight carries no credentials by design; let the API answer it.
  if (request.method === "OPTIONS") {
    return forwardToApi(new Request(request, { headers }), env);
  }

  const authorization = headers.get("authorization") ?? "";
  const token = /^Bearer\s+(.+)$/i.exec(authorization)?.[1]?.trim();
  if (!token) {
    return jsonError(401, "unauthenticated", "Sign in to access this resource.");
  }

  const userId = await resolveUser(token, env);
  if (!userId) {
    return jsonError(401, "invalid_session", "Your session is not valid. Sign in again.");
  }

  /*
   * AUTHENTICATION IS NOT AUTHORIZATION.
   *
   * This console is single-tenant: there is no per-user scoping, so any account
   * that reaches the API is a full operator over real seller PII. The Supabase
   * project also allows self-signup and Google sign-in, which together meant
   * "require a session" would have let ANY member of the public register and
   * walk straight in -- a lock whose key is handed out at the door.
   *
   * So membership is explicit. FAIL CLOSED: an unset or empty allowlist
   * authorizes nobody. That can take production down if the secret is missing,
   * which is the correct direction to fail -- the alternative is what this
   * hotfix exists to repair.
   */
  const allowed = new Set(
    String(env.OPS_ALLOWED_USER_IDS ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
  );
  if (!allowed.has(userId)) {
    return jsonError(403, "not_authorized", "This account is not authorized for operator access.");
  }

  if (env.OPS_DASHBOARD_SECRET) {
    headers.set("x-ops-dashboard-secret", env.OPS_DASHBOARD_SECRET);
  }
  // Lets the API attribute actions to a real operator instead of to a shared
  // credential. It is provenance, never authority.
  headers.set("x-ops-user-id", userId);

  return forwardToApi(new Request(request, { headers }), env);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      if (isAgentPath(url.pathname) && env.AGENT_ENABLED !== "1") {
        return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
      }
      if (isBrowserApiPath(url.pathname)) {
        return handleBrowserApi(request, env);
      }
      return forwardToApi(request, env);
    }

    // Static assets are served directly. Their cache/Content-Type contract
    // lives in apps/dashboard/static/_headers, which Cloudflare applies to
    // asset responses -- one source of truth, not two.
    return env.ASSETS.fetch(request);
  },

  /**
   * Cloudflare Email Routing entrypoint (inbound email → Email Command).
   *
   * The raw RFC 822 message is forwarded to the API, which parses, dedupes,
   * resolves and routes it. Authenticated with EMAIL_INBOUND_SECRET; without
   * it the message is rejected at SMTP time rather than silently dropped, so
   * the sender learns it did not arrive.
   */
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    if (!env.EMAIL_INBOUND_SECRET) {
      message.setReject("Inbound email is not configured");
      return;
    }
    if (message.rawSize > 25 * 1024 * 1024) {
      message.setReject("Message too large");
      return;
    }
    const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
    let binary = "";
    for (let i = 0; i < raw.length; i += 0x8000) binary += String.fromCharCode(...raw.subarray(i, i + 0x8000));
    const res = await forwardToApi(
      new Request("https://internal.invalid/api/webhooks/email/inbound", {
        method: "POST",
        headers: { "content-type": "application/json", "x-email-inbound-secret": env.EMAIL_INBOUND_SECRET },
        body: JSON.stringify({ source: "cloudflare", envelope_from: message.from, envelope_to: message.to, raw_base64: btoa(binary) }),
      }),
      env
    );
    if (res.status >= 500) {
      // Temporary failure: reject so the sending server retries later instead of losing the reply.
      message.setReject("Temporary failure, try again later");
    }
  },

  /**
   * Cloudflare Cron Trigger entrypoint.
   *
   * Authentication is CRON_SECRET, exactly as before -- the provenance header
   * is metadata only and never authenticates. See lib/security/cron-auth.js.
   *
   * INERT BY DEFAULT: staging sets CRON_ENABLED=false so deploying this Worker
   * does not start firing real work against production data.
   */
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (String(env.CRON_ENABLED ?? "false").toLowerCase() !== "true") {
      console.log(`cron.skipped cron=${event.cron} reason=CRON_ENABLED_false`);
      return;
    }

    if (!env.CRON_SECRET) {
      // Fail closed and loudly. The API would reject us anyway (missing secret
      // in a production runtime is a 500 there), but do not even send it.
      console.error(`cron.skipped cron=${event.cron} reason=CRON_SECRET_missing`);
      return;
    }

    // DEFAULT DENY, THREE TIMES OVER. An unrecognised DEPLOYMENT_ENV resolves to
    // an EMPTY job table; an expression absent from that table resolves to an
    // empty job list; and each surviving job must ALSO name an env flag that is
    // explicitly "true". A schedule can therefore only fire a job that was
    // written down for THAT environment by name AND separately switched on.
    const table = CRON_JOBS_BY_ENV[String(env.DEPLOYMENT_ENV ?? "")] ?? {};
    const registered = table[event.cron] ?? [];
    if (registered.length === 0) {
      console.log(
        `cron.skipped cron=${event.cron} env=${env.DEPLOYMENT_ENV ?? "unset"} reason=no_job_registered`
      );
      return;
    }

    // PER-JOB AUTHORITY. CRON_ENABLED is a master switch, never a job switch:
    // flipping it must not awaken a job nobody approved. Each job carries its
    // own flag, so adding a future job to the registry leaves it OFF until it
    // is separately commissioned.
    const jobs = registered.filter((job) => {
      const enabled = String((env as never as Record<string, string | undefined>)[job.enabledBy] ?? "false")
        .toLowerCase() === "true";
      if (!enabled) {
        console.log(`cron.skipped cron=${event.cron} job=${job.id} reason=${job.enabledBy}_not_true`);
      }
      return enabled;
    });

    if (jobs.length === 0) {
      console.log(`cron.skipped cron=${event.cron} reason=no_job_enabled`);
      return;
    }

    for (const job of jobs) {
      // Sub-minute cadence: Cron Triggers fire at most once a minute, so a job
      // with repeatEveryMs is forwarded at each offset inside the one minute
      // (0, 30s, ...). Each run is its own POST; the API route decides.
      const offsets = job.repeatEveryMs && job.repeatEveryMs > 0 && job.repeatEveryMs < 60_000
        ? Array.from({ length: Math.floor(60_000 / job.repeatEveryMs) }, (_, i) => i * job.repeatEveryMs!)
        : [0];
      for (const offsetMs of offsets) ctx.waitUntil(
        (offsetMs ? new Promise((resolve) => setTimeout(resolve, offsetMs)) : Promise.resolve()).then(() => forwardToApi(
          new Request(`https://internal.invalid${job.path}`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${env.CRON_SECRET}`,
              // Provider-neutral provenance. NOT an authenticator.
              "x-internal-cron-source": "cloudflare",
              "user-agent": "cloudflare-cron/1.0",
              ...(job.body ? { "content-type": "application/json" } : {}),
            },
            ...(job.body ? { body: JSON.stringify(job.body) } : {}),
          }),
          env
        )).then(
          (r) => console.log(`cron.done cron=${event.cron} job=${job.id} path=${job.path} offset_ms=${offsetMs} status=${r.status}`),
          (e) => console.error(`cron.failed cron=${event.cron} job=${job.id} path=${job.path} error=${e}`)
        )
      );
    }
  },
};

/**
 * CRON JOB TABLE -- scoped BY DEPLOYMENT ENVIRONMENT.
 *
 * Previously a single shared map keyed only by cron expression. That made the
 * schedule list the ONLY thing standing between production and 13 jobs,
 * including queue/run, campaign feed and campaign activation. Adding one
 * trigger expression to production would have fired every job sharing it.
 *
 * Now the environment selects the table first. Production physically cannot
 * reach a job that is not written in PRODUCTION_CRON_JOBS, whatever triggers a
 * wrangler config declares and whatever CRON_ENABLED is set to.
 *
 * COMMISSIONED FOR PRODUCTION OUTBOUND (operator authorization, this commit):
 *   /api/internal/queue/run   dispatches the send queue. This is the ONLY
 *   send-capable job in any table. It remains subject to every runtime rail it
 *   always had -- operator brakes, contact window, DNC/opt-out, suppression,
 *   sender eligibility, idempotency, global lock and per-run caps -- none of
 *   which this commit touches. Registering it only lets the runner be ASKED to
 *   run; system_control still decides whether any row may leave.
 *
 * DELIBERATELY ABSENT FROM EVERY TABLE (each can cause a seller-visible send,
 * or arm a row that a later processor would send):
 *   /api/internal/queue/retry                    re-arms failed sends
 *   /api/internal/queue/force-due                pulls schedules forward to now
 *   /api/internal/campaigns/feed                 builds outbound campaign work
 *   /api/internal/campaigns/activate-due         activates campaigns
 *   /api/internal/campaigns/recover-stale-expired  inserts live `scheduled` rows
 *   /api/internal/autopilot/run                  broad autopilot
 *   /api/internal/seller-flow/flush-inbound-bursts   unbraked follow-up leg
 *   /api/internal/seller-flow/recover-inbound        unbraked follow-up leg
 *   /api/internal/webhooks/recover-inbound       drives the auto-reply pipeline
 *   /api/internal/offers/recalculate             mutates monetary state
 */
type CronJob = {
  /** Stable identifier used in logs and in the scheduler proof. */
  id: string;
  /** Env var that must be exactly "true" for this job to run. Per-job authority. */
  enabledBy: string;
  path: string;
  body?: Record<string, unknown>;
  /** Sub-minute cadence on the "* * * * *" lane (e.g. 30_000 = :00 and :30). */
  repeatEveryMs?: number;
};

/**
 * SELLER-STATE RECONCILIATION - the job this mission commissions.
 *
 * Repairs canonical seller lifecycle state: inbox_thread_state rows that are
 * active, non-archived, non-suppressed and stale, whose next_action is NULL or
 * the legacy empty-string sentinel. For each it copies the next_action already
 * present on the canonical acquisition_opportunities row; with no canonical
 * evidence it writes the non-send sentinel `human_review`.
 *
 * It is send-incapable STRUCTURALLY, not because a flag happens to be off:
 *   - the route passes an explicit ONE-ENTRY sweep allowlist, so six unsafe
 *     sweeps (offer enqueue, follow-up scheduling, closing-case creation,
 *     decision-engine runs, negotiation/monetary rewrites, transition replay)
 *     never execute;
 *   - the one sweep writes exactly one table, inbox_thread_state, via
 *     patchUniversalLeadState. It touches no send_queue, seller_offers or
 *     closing_cases row;
 *   - it never invents an outbound action. Absent canonical evidence it surfaces
 *     the lead to a human instead of guessing;
 *   - the API side additionally requires an unambiguous cloudflare:production
 *     identity, so a staging deploy holding this secret is refused.
 */
const SELLER_STATE_RECONCILIATION: CronJob = {
  id: "seller_state_reconciliation",
  enabledBy: "CRON_SELLER_STATE_RECONCILE_ENABLED",
  path: "/api/internal/seller-flow/reconcile-state",
  body: { limit: 100 },
};

/**
 * DELIVERY RECONCILIATION - approved and proven send-incapable previously.
 *
 * Distinct from seller-state reconciliation: this reconciles provider DELIVERY
 * outcomes that were never written back. The only send_queue statuses it can
 * write are delivered/sent/terminal, which are disjoint from the five the
 * processor claims, so it cannot produce a claimable row. Its status merge is
 * monotonic. include_polling_fallback:false disables its one outbound provider
 * call, leaving pure database reconciliation with no external contact.
 */
const DELIVERY_RECONCILIATION: CronJob = {
  id: "delivery_reconciliation",
  enabledBy: "CRON_DELIVERY_RECONCILE_ENABLED",
  path: "/api/internal/webhooks/recover-delivery",
  body: { include_polling_fallback: false },
};

/**
 * PRODUCTION QUEUE RUNNER -- the send-capable lane.
 *
 * Deliberately carries NO body. limit, batch size, hard cap, daily/market/
 * per-number caps and the contact window all come from system_control, so the
 * operator control plane stays the single authority over throughput. Passing a
 * body here would let a deploy silently outrank a live operator setting.
 *
 * scheduled_for on the row decides whether it is due; nothing here rewrites it.
 */
const QUEUE_RUN: CronJob = {
  id: "queue_run",
  enabledBy: "CRON_QUEUE_RUN_ENABLED",
  path: "/api/internal/queue/run",
};

/**
 * WORKFLOW RUNTIME TICK -- the workflow scheduler.
 *
 * PRODUCTION-COMMISSIONING-1 moved this here from apps/api/vercel.json. It was
 * the ONLY thing driving Workflow V2: one tick bridges canonical
 * `automation_events` into the workflow inbox, then executes whatever
 * `workflow_scheduled_tasks` became due. Without it a workflow `wait` node
 * never wakes, so "future work schedules itself" was untrue.
 *
 * Send-incapable, structurally and on two independent grounds:
 *   - runWorkflowRuntimeTick returns live_send_blocked:true and
 *     no_outbound_messages_sent:true; workflow-generated communication is
 *     written `no_send` and the queue processor refuses it;
 *   - matchDefinitions requires `status = 'active'`. The 14 real acquisition
 *     workflows are `published`, so a bridged event reaches the matcher and the
 *     matcher selects nothing until an operator arms a definition.
 *
 * `workflow_event_bridge_mode` (default `active_only`) is the kill switch.
 */
const WORKFLOW_RUNTIME_TICK: CronJob = {
  id: "workflow_runtime_tick",
  enabledBy: "CRON_WORKFLOW_RUNTIME_ENABLED",
  path: "/api/internal/workflows/runtime-tick",
};

/**
 * QUEUE RECONCILIATION -- send-incapable queue state repair.
 *
 * Also moved from apps/api/vercel.json. Keeps send_queue lifecycle state
 * honest (stale-expiration containment); it writes terminal//delivered states
 * that are disjoint from the statuses the processor claims, so it cannot
 * produce a claimable row.
 */
const QUEUE_RECONCILE: CronJob = {
  id: "queue_reconcile",
  enabledBy: "CRON_QUEUE_RECONCILE_ENABLED",
  path: "/api/internal/queue/reconcile",
};

/**
 * CAMPAIGN EXECUTION -- scheduled activation + rolling refill.
 *
 * Commissioned 2026-09-28 by explicit operator authorization ("Wire both
 * Cloudflare jobs. Enable their production flags."). Both lived only in
 * apps/api/vercel.json; when those crons were removed nothing replaced them,
 * so in production:
 *   - a `scheduled` campaign never became `active`, and queue/run refuses rows
 *     of a non-live campaign, so its rows could never leave;
 *   - a live campaign never got past its first queue chunk (Minneapolis: 50
 *     queued, 453 eligible sellers `ready` with nothing to queue them).
 *
 * Neither job transmits. Activation walks scheduled->active (a schedule more
 * than two hours stale is marked missed, never auto-fired); the feeder writes
 * send_queue rows inside the campaign's contact window. queue/run remains the
 * only sender, under every operator brake, window, suppression and sender rail.
 * Like the runner, neither carries a body: caps come from the campaign row.
 */
const CAMPAIGN_ACTIVATE_DUE: CronJob = {
  id: "campaign_activate_due",
  enabledBy: "CRON_CAMPAIGN_ACTIVATE_DUE_ENABLED",
  path: "/api/internal/campaigns/activate-due",
};

const CAMPAIGN_FEED: CronJob = {
  id: "campaign_feed",
  enabledBy: "CRON_CAMPAIGN_FEED_ENABLED",
  path: "/api/internal/campaigns/feed",
};

/**
 * Campaign autopilot (founder 2026-12-19: "This needs to be automated ... I want to and need to be fully hands off").
 * Decides the agents' pending campaign requests (launch, build targets, throughput, feeder on) under the OWNER's
 * standing policy (public.campaign_autopilot_policy). Inert without an enabled, unexpired owner policy; decides nothing
 * while any emergency stop is set. Never transmits: approved work runs through the same services a human approval
 * runs (Composer launch, target build, campaign edit); queue/run stays the only sender.
 */
const CAMPAIGN_AUTOPILOT: CronJob = {
  id: "campaign_autopilot",
  enabledBy: "CRON_CAMPAIGN_AUTOPILOT_ENABLED",
  path: "/api/internal/campaigns/autopilot",
};

/**
 * Closing automation (2026-09-29): routine title / buyer follow-ups,
 * stop conditions, escalation. It never sends — it writes
 * closing_email_requests for the email system — and never moves a stage or
 * money. Kill switch: system_control closing_automation_enabled.
 */
const CLOSING_AUTOMATION: CronJob = {
  id: "closing_automation",
  enabledBy: "CRON_CLOSING_AUTOMATION_ENABLED",
  path: "/api/internal/closings/automation",
};

/**
 * Email dispatch (2026-09-29): the ONE email sender. Bridges Closing
 * Authority requests into the outbox, revalidates every due message against
 * live business state, sends through the brand's provider, fetches inbound
 * attachments, evaluates email health, writes a heartbeat. Send-capable, so it
 * lives on the send lane; it sends nothing unless EMAIL_SEND_ENABLED=true AND
 * system_control.email_enabled='true'.
 */
const EMAIL_DISPATCH: CronJob = {
  id: "email_dispatch",
  enabledBy: "CRON_EMAIL_DISPATCH_ENABLED",
  path: "/api/internal/email/dispatch",
};

/**
 * NOTIFICATION CENTER 2.0 story projector (RC 8.2), every 30 s. Incremental
 * pass over the platform event envelope + notification_events past the
 * projector cursor; writes ONLY notification_stories /
 * notification_story_inputs / notification_story_projector. Send-incapable: it
 * queues, sends and mutates no seller, campaign or alert state. A no-op that
 * says so while the projection migration is unapplied. Registered here but NOT
 * commissioned: CRON_NOTIFICATION_STORIES_PROJECT_ENABLED is absent from every
 * wrangler config, and its every-minute projection lane is not a declared trigger, until
 * the post-deploy enablement step. repeatEveryMs fires it at :00 and :30.
 */
const NOTIFICATION_STORIES_PROJECT: CronJob = {
  id: "notification_stories_project",
  enabledBy: "CRON_NOTIFICATION_STORIES_PROJECT_ENABLED",
  path: "/api/internal/notifications/stories/project",
  repeatEveryMs: 30_000,
};

/**
 * Workflow orchestrator (2026-09-29, operator-commissioned: "Wire the Workflow
 * Orchestrator into the canonical Cloudflare scheduler behind its explicit
 * production flag and enable it"). Ingests workflow_events past a durable
 * cursor, starts runs of ARMED studio workflows, steps due runs under a lease,
 * writes a heartbeat. It transmits nothing itself: every action is a typed
 * capability over a canonical domain function; the only send capability
 * (outbound.send_sms) requires an operator Approval on every path and then
 * only writes a send_queue row that queue/run sends under every brake.
 * Double gate: WORKFLOW_ORCHESTRATOR_ENABLED + system_control
 * workflow_orchestrator_enabled.
 */
const WORKFLOW_ORCHESTRATOR: CronJob = {
  id: "workflow_orchestrator",
  enabledBy: "CRON_WORKFLOW_ORCHESTRATOR_ENABLED",
  path: "/api/internal/workflow-studio/orchestrator/tick",
};

/**
 * Signal Center evaluator (Platform 7.0, NOT commissioned). Reads the platform
 * event envelope past a durable checkpoint, Analytics Lab rates per campaign /
 * sender, queue health and the New Replies bucket; writes only its own signal
 * tables and notification_events (domain 'signals'). Send-incapable: it queues,
 * sends and mutates no seller state. Triple gate: CRON_SIGNAL_EVALUATE_ENABLED
 * (this registration) + SIGNAL_CENTER_ENABLED (container ceiling) +
 * system_control.signal_center_enabled; then only ARMED rules run. Fails closed
 * (does nothing) while the Signal Center migration is unapplied.
 */
const SIGNAL_EVALUATE: CronJob = {
  id: "signal_evaluate",
  enabledBy: "CRON_SIGNAL_EVALUATE_ENABLED",
  path: "/api/internal/signals/evaluate",
};

/**
 * Canonical scoring backfill (NOT commissioned). Runs the Acquisition Decision
 * Engine over every property, a few chunks per tick, writing compact,
 * version-stamped, NON-monetary rows to property_acquisition_scores and its
 * cursor to system_control.acquisition_scoring_backfill. Send-incapable: it
 * queues, sends and mutates no seller state, and never writes the legacy
 * properties.final_acquisition_score. Self-throttling: pauses inside the
 * operator contact window and when the DB load probe is hot. Triple gate:
 * CRON_SCORING_BACKFILL_ENABLED (this registration) +
 * ACQUISITION_SCORING_BACKFILL_ENABLED (container ceiling) + state.status
 * 'running' (operator start/pause). Body is the fixed action "tick".
 */
const SCORING_BACKFILL: CronJob = {
  id: "scoring_backfill",
  enabledBy: "CRON_SCORING_BACKFILL_ENABLED",
  path: "/api/internal/acquisition/scoring-backfill",
  body: { action: "tick" },
};

/**
 * Entity Graph property facts INCREMENTAL refresh (RC 8.5.5, NOT commissioned).
 * Recomputes eg_property_facts rows whose inputs changed since the last ok run
 * (entity-graph-facts-refresh.js). Send-incapable: it writes only
 * public.eg_property_facts + public.eg_refresh_log, never a source table.
 * Self-skips the 11:15-14:30 UTC heavy-read blackout. Double gate:
 * CRON_EG_FACTS_REFRESH_ENABLED (this registration) + EG_FACTS_REFRESH_ENABLED
 * (container ceiling). No body and no query: the route's default mode is
 * incremental; the full refresh is an operator run, never scheduled here.
 */
const EG_FACTS_REFRESH: CronJob = {
  id: "eg_facts_refresh",
  enabledBy: "CRON_EG_FACTS_REFRESH_ENABLED",
  path: "/api/internal/entity-graph/facts-refresh",
};

/**
 * Entity Graph Overview snapshot (RC 8.5.9, NOT commissioned). Rewrites every
 * scope's unfiltered universe into public.eg_overview_snapshot
 * (entity-graph-overview-service.js writeOverviewSnapshots); the live Overview
 * reads those rows and never scans a universe. Send-incapable: it writes only
 * public.eg_overview_snapshot. Its own expression, "45 3,9,15,21 * * *":
 * 09:45 UTC (after the 09:17 read-model refresh), then every 6 hours, so it
 * never fires inside the 11:15-14:30 UTC heavy-read blackout. Double gate:
 * CRON_EG_OVERVIEW_SNAPSHOT_ENABLED (this registration) +
 * EG_OVERVIEW_SNAPSHOT_ENABLED (container ceiling). No body and no query: all
 * tabs.
 */
const EG_OVERVIEW_SNAPSHOT: CronJob = {
  id: "eg_overview_snapshot",
  enabledBy: "CRON_EG_OVERVIEW_SNAPSHOT_ENABLED",
  path: "/api/internal/entity-graph/overview-snapshot",
};

/**
 * R2 AGENT RUNTIME TICK (Intelligence 2.0, NOT commissioned). Reaps expired
 * leases, enqueues due agent.runtime_schedule slots, runs <= tick_max_jobs
 * registered handlers (R2: ops.health_check only -- deterministic, no LLM, $0)
 * inside a hard wall-clock budget, heartbeats. Send-incapable: writes only
 * schema agent (job rows, job_event, findings, heartbeat); its only reads
 * outside agent are 8 fixed system_control keys and two LIMITed send_queue
 * counts. Triple gate: CRON_AGENT_RUNTIME_ENABLED (this registration) +
 * AGENT_RUNTIME_ENABLED and AGENT_ENABLED (container) +
 * agent.runtime_limits.runtime_enabled (DB, plus per-kind switches and the
 * emergency stop). Rides the send-incapable one-minute "*\/1" lane, never the
 * send lane.
 */
const AGENT_RUNTIME_TICK: CronJob = {
  id: "agent_runtime_tick",
  enabledBy: "CRON_AGENT_RUNTIME_ENABLED",
  path: "/api/internal/agent/runtime/tick",
};

/**
 * THE ONE GOVERNED PRODUCTION SCHEDULE.
 *
 * PRODUCTION-COMMISSIONING-1: until this commit a live Vercel deployment was
 * ALSO running 15 crons against this same production database from
 * apps/api/vercel.json -- including `/queue/run` every minute, plus
 * `/autopilot/run`, `/campaigns/feed`, `/campaigns/activate-due`,
 * `/queue/retry` and the two seller-flow follow-up legs, every one of which
 * this table deliberately excludes. Proven by heartbeat cadence: keys written
 * only by Vercel-only routes advanced on exactly their vercel.json intervals
 * while running a build 135 commits behind production.
 *
 * Two executors on one send queue is a duplicate-live-send hazard, and the
 * stale one carried jobs that were never granted production authority. The
 * crons are now removed from vercel.json so this table is the only scheduler,
 * and the two lanes worth keeping were moved here under their own flags.
 *
 * Still deliberately absent (each can cause a seller-visible send or arm a row
 * a later processor would send): queue/retry, queue/force-due,
 * campaigns/recover-stale-expired, autopilot/run,
 * outbound/feed-master-owners, seller-flow/flush-inbound-bursts,
 * seller-flow/recover-inbound, webhooks/recover-inbound, offers/recalculate.
 * Campaign feed/activation were commissioned 2026-09-28 (CAMPAIGN_ACTIVATE_DUE,
 * CAMPAIGN_FEED above).
 */
const PRODUCTION_CRON_JOBS: Record<string, CronJob[]> = {
  "*/5 * * * *": [
    SELLER_STATE_RECONCILIATION,
    DELIVERY_RECONCILIATION,
    WORKFLOW_RUNTIME_TICK,
    QUEUE_RECONCILE,
    CAMPAIGN_ACTIVATE_DUE,
    CAMPAIGN_FEED,
    CAMPAIGN_AUTOPILOT,
    CLOSING_AUTOMATION,
    WORKFLOW_ORCHESTRATOR,
    SIGNAL_EVALUATE,
    SCORING_BACKFILL,
    EG_FACTS_REFRESH,
  ],
  // Separate expression: the send lane's cadence must be tunable without
  // touching reconciliation, and a reader must see at a glance which schedule
  // is send-capable.
  "* * * * *": [QUEUE_RUN, EMAIL_DISPATCH],
  // Notification Center projection lane (send-incapable). Its own expression so
  // the send lane above carries senders only. NOT declared in any wrangler
  // trigger list yet, so Cloudflare never invokes it until the post-deploy
  // enablement adds the trigger AND CRON_NOTIFICATION_STORIES_PROJECT_ENABLED.
  "*/1 * * * *": [NOTIFICATION_STORIES_PROJECT, AGENT_RUNTIME_TICK],
  // Entity Graph Overview snapshot lane (send-incapable): 03:45, 09:45, 15:45,
  // 21:45 UTC. None falls inside the 11:15-14:30 UTC heavy-read blackout.
  "45 3,9,15,21 * * *": [EG_OVERVIEW_SNAPSHOT],
};

/**
 * STAGING RUNS NOTHING.
 *
 * Staging shares the PRODUCTION database, so a staging cron is a
 * production-affecting cron. There is no such thing as a "safe staging
 * reconciliation" against real seller rows. The table is empty and
 * wrangler.jsonc declares no triggers, so Cloudflare never even invokes
 * scheduled() there. Even if a trigger were re-added, this empty table denies
 * every expression - and the API would refuse a staging identity anyway.
 */
const STAGING_CRON_JOBS: Record<string, CronJob[]> = {};

const CRON_JOBS_BY_ENV: Record<string, Record<string, CronJob[]>> = {
  production: PRODUCTION_CRON_JOBS,
  staging: STAGING_CRON_JOBS,
};

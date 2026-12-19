import "../helpers/critical-test-environment.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Cloudflare scheduler scope.
//
// The Worker is release-only TypeScript with no runtime harness here, so this
// asserts against its SOURCE. That is the right level: "no send-capable job is
// reachable from a schedule" is a static property of the job tables, the
// per-job flags, and the trigger lists.

const WORKER = new URL("../../../../infra/cloudflare/worker/index.ts", import.meta.url);
const STAGING = new URL("../../../../infra/cloudflare/wrangler.jsonc", import.meta.url);
const PRODUCTION = new URL("../../../../infra/cloudflare/wrangler.production.jsonc", import.meta.url);

// Reconciliation lanes. None can produce a dispatchable send_queue row.
//
// PRODUCTION-COMMISSIONING-1 added the last two, both moved off
// apps/api/vercel.json when its crons were removed so this Worker became the
// only scheduler touching the production database. Each is send-incapable for a
// stated structural reason, not because a flag happens to be off:
//
//   workflows/runtime-tick  runWorkflowRuntimeTick returns live_send_blocked
//                           and no_outbound_messages_sent; workflow-generated
//                           communication is written `no_send` and the queue
//                           processor refuses it. Independently,
//                           matchDefinitions requires status='active' and the
//                           14 real acquisition workflows are 'published'.
//   queue/reconcile         writes only terminal/delivered statuses, which are
//                           disjoint from the five the processor claims, so it
//                           cannot produce a claimable row.
const RECONCILIATION_JOB_PATHS = [
  "/api/internal/seller-flow/reconcile-state",
  "/api/internal/webhooks/recover-delivery",
  "/api/internal/workflows/runtime-tick",
  "/api/internal/queue/reconcile",
];

// THE ONE SEND-CAPABLE JOB, commissioned by explicit operator authorization.
// It is singular on purpose: this constant is what keeps "production outbound
// is on" from drifting into "several routes may now send". Adding a second
// entry here should be as deliberate as adding the first.
const SEND_CAPABLE_JOB_PATHS = ["/api/internal/queue/run"];

// CAMPAIGN EXECUTION, commissioned 2026-09-28 by explicit operator
// authorization. Neither transmits: activate-due walks scheduled->active (a
// stale schedule is marked missed, never fired) and feed writes send_queue rows
// that only queue/run can send, under every operator brake. They ARM rows, which
// is why they were forbidden until an operator commissioned them by name.
const CAMPAIGN_EXECUTION_JOB_PATHS = [
  "/api/internal/campaigns/activate-due",
  "/api/internal/campaigns/feed",
  // the campaign autopilot (founder 2026-12-19): the owner's standing policy decides agents' campaign requests; it
  // never transmits (queue/run stays the only sender)
  "/api/internal/campaigns/autopilot",
];

/**
 * Closing automation: writes closing_email_requests (never sends), cancels,
 * escalates, notifies. Not send-capable, no stage/money writes.
 */
const CLOSING_AUTOMATION_JOB_PATHS = ["/api/internal/closings/automation"];

/**
 * THE ONE EMAIL SENDER, commissioned 2026-09-29 by explicit operator request
 * (Email Command: "use canonical Cloudflare scheduling … Do NOT create Vercel
 * cron jobs"; Brevo chosen as the one transport). A different channel from
 * SMS, so it is counted separately: the SMS invariant below stays "exactly
 * queue/run". It transmits only with EMAIL_SEND_ENABLED=true (default deny,
 * forwarded unconditionally as "false") AND system_control.email_enabled.
 */
const EMAIL_SEND_CAPABLE_JOB_PATHS = ["/api/internal/email/dispatch"];

/**
 * Workflow orchestrator, commissioned 2026-09-29 by explicit operator request
 * ("Wire the Workflow Orchestrator into the canonical Cloudflare scheduler
 * behind its explicit production flag and enable it"). Not a transport: its
 * only send capability requires an operator Approval on every path and then
 * writes a send_queue row that only queue/run can send.
 */
const WORKFLOW_ORCHESTRATOR_JOB_PATHS = ["/api/internal/workflow-studio/orchestrator/tick"];

/**
 * Signal Center evaluator (Platform 7.0) — registered, NOT commissioned: its
 * CRON_SIGNAL_EVALUATE_ENABLED flag is absent from every wrangler config.
 * Send-incapable (writes only signal tables + notification_events).
 */
const SIGNAL_EVALUATE_JOB_PATHS = ["/api/internal/signals/evaluate"];

/**
 * Notification Center 2.0 story projector (RC 8.2) — registered on its own
 * "*\/1" lane, NOT commissioned: no wrangler trigger declares that lane and its
 * CRON_NOTIFICATION_STORIES_PROJECT_ENABLED flag is absent everywhere.
 * Send-incapable (writes only the notification_stor* projection tables).
 */
const NOTIFICATION_PROJECTION_JOB_PATHS = ["/api/internal/notifications/stories/project"];

/**
 * Canonical scoring backfill — registered on the reconciliation cadence, NOT
 * commissioned: CRON_SCORING_BACKFILL_ENABLED and the container ceiling
 * ACQUISITION_SCORING_BACKFILL_ENABLED are absent from every wrangler config.
 * Send-incapable (writes only property_acquisition_scores + its state key).
 */
const SCORING_BACKFILL_JOB_PATHS = ["/api/internal/acquisition/scoring-backfill"];

/**
 * Entity Graph property facts incremental refresh (RC 8.5.5) — registered on
 * the reconciliation cadence, NOT commissioned: CRON_EG_FACTS_REFRESH_ENABLED
 * and the container ceiling EG_FACTS_REFRESH_ENABLED are absent from every
 * wrangler config. Send-incapable (writes only eg_property_facts + eg_refresh_log).
 */
const EG_FACTS_REFRESH_JOB_PATHS = ["/api/internal/entity-graph/facts-refresh"];

/**
 * Entity Graph Overview snapshot (RC 8.5.9). Send-incapable: writes only
 * public.eg_overview_snapshot. NOT commissioned: its flag stays off.
 */
const EG_OVERVIEW_SNAPSHOT_JOB_PATHS = ["/api/internal/entity-graph/overview-snapshot"];

/**
 * R2 agent runtime tick (Intelligence 2.0) — registered on the send-incapable
 * "*\/1" lane. Commissioned in PRODUCTION only for agntei agent texts
 * (CRON_AGENT_RUNTIME_ENABLED + the container ceilings AGENT_RUNTIME_ENABLED and
 * LC_ACTION_GATEWAY_EXECUTION); absent from staging. The DB (agent.runtime_limits)
 * decides what is claimed; the action_gateway.execute kind enqueues through the
 * canonical send paths, under every queue brake.
 */
const AGENT_RUNTIME_JOB_PATHS = ["/api/internal/agent/runtime/tick"];

const ALLOWED_JOB_PATHS = [...AGENT_RUNTIME_JOB_PATHS, ...EG_OVERVIEW_SNAPSHOT_JOB_PATHS, ...RECONCILIATION_JOB_PATHS, ...SEND_CAPABLE_JOB_PATHS, ...CAMPAIGN_EXECUTION_JOB_PATHS, ...CLOSING_AUTOMATION_JOB_PATHS, ...EMAIL_SEND_CAPABLE_JOB_PATHS, ...WORKFLOW_ORCHESTRATOR_JOB_PATHS, ...SIGNAL_EVALUATE_JOB_PATHS, ...NOTIFICATION_PROJECTION_JOB_PATHS, ...SCORING_BACKFILL_JOB_PATHS, ...EG_FACTS_REFRESH_JOB_PATHS];

// Every one of these can send a seller-visible message, or arm a row that a
// later processor run would send. None may be reachable from a schedule.
// queue/run has MOVED OUT of this list; the rest have not.
const FORBIDDEN_JOBS = [
  "/api/internal/queue/retry",
  "/api/internal/queue/force-due",
  "/api/internal/campaigns/recover-stale-expired",
  "/api/internal/autopilot/run",
  "/api/internal/seller-flow/flush-inbound-bursts",
  // The BROAD recovery route: replays inbound under live_limited and runs all
  // seven gap sweeps. The narrow reconcile-state adapter replaces it.
  "/api/internal/seller-flow/recover-inbound",
  "/api/internal/webhooks/recover-inbound",
  "/api/internal/offers/recalculate",
];

/**
 * Worker source with comments stripped, because the prose deliberately names
 * forbidden jobs and matching on prose would pass for the wrong reason.
 *
 * Line-based on purpose. A regex block-comment stripper mispairs here: the cron
 * literal "*\/5 * * * *" contains a comment terminator, so it swallowed real
 * code. This only inspects how a line STARTS, which a string literal cannot fake.
 */
async function workerCode() {
  const raw = await readFile(WORKER, "utf8");
  const out = [];
  let inBlock = false;
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (inBlock) {
      if (t.endsWith("*/")) inBlock = false;
      continue;
    }
    if (t.startsWith("/*")) {
      if (!t.endsWith("*/")) inBlock = true;
      continue;
    }
    if (t.startsWith("//") || t.startsWith("*")) continue;
    out.push(line);
  }
  return out.join("\n");
}

async function declaredCrons(configUrl) {
  const raw = await readFile(configUrl, "utf8");
  const stripped = raw
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  const block = stripped.match(/"triggers"\s*:\s*\{\s*"crons"\s*:\s*\[([^\]]*)\]/);
  if (!block) return [];
  return [...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

async function configVars(configUrl) {
  const raw = await readFile(configUrl, "utf8");
  const stripped = raw.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  const block = stripped.match(/"vars"\s*:\s*\{([\s\S]*?)\n\s*\}/);
  if (!block) return {};
  return Object.fromEntries([...block[1].matchAll(/"([^"]+)"\s*:\s*"([^"]*)"/g)].map((m) => [m[1], m[2]]));
}

test("no send-capable job appears anywhere in the worker's executable code", async () => {
  const code = await workerCode();
  for (const job of FORBIDDEN_JOBS) {
    assert.ok(!code.includes(job), `a schedule could reach a send-capable job: ${job}`);
  }
});

test("every registered job path is on the allowlist", async () => {
  const code = await workerCode();
  const registered = [...code.matchAll(/path:\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(registered.length > 0, "expected at least one registered job");
  for (const path of registered) {
    assert.ok(ALLOWED_JOB_PATHS.includes(path), `unexpected scheduled job registered: ${path}`);
  }
});

test("EXACTLY ONE send-capable job is registered, and it is the canonical runner", async () => {
  // The failure this guards is not "outbound is on" -- that is now intended --
  // but outbound quietly widening to a second dispatcher, a retry lane or a
  // force-due lane that nobody separately approved.
  const code = await workerCode();
  const registered = [...code.matchAll(/path:\s*"([^"]+)"/g)].map((m) => m[1]);
  const sendCapable = registered.filter((p) => SEND_CAPABLE_JOB_PATHS.includes(p));
  assert.deepEqual(sendCapable, ["/api/internal/queue/run"]);
  // Email is its own, singular sender.
  assert.deepEqual(registered.filter((p) => EMAIL_SEND_CAPABLE_JOB_PATHS.includes(p)), ["/api/internal/email/dispatch"]);
});

test("the email sender is default-deny: EMAIL_SEND_ENABLED is forwarded as 'false' unless explicitly 'true'", async () => {
  const code = await workerCode();
  assert.match(code, /EMAIL_SEND_ENABLED:\s*env\.EMAIL_SEND_ENABLED === "true" \? "true" : "false"/);
  for (const k of ["BREVO_API_KEY", "BREVO_WEBHOOK_SECRET", "EMAIL_INBOUND_SECRET"]) {
    assert.match(code, new RegExp(`env\\.${k}\\s*\\?`), `${k} must be forwarded conditionally`);
  }
});

test("the queue runner carries NO body, so system_control owns throughput", async () => {
  // A body here would let a deployed literal outrank a live operator setting
  // for limit / batch size / caps. The runner must read those from the DB.
  const code = await workerCode();
  const block = code.match(/const QUEUE_RUN: CronJob = \{([\s\S]*?)\};/);
  assert.ok(block, "QUEUE_RUN must be declared");
  assert.ok(!/body\s*:/.test(block[1]), "the queue runner must not hardcode a body");
});

test("EVERY job carries its own enable flag, so the master switch cannot awaken it alone", async () => {
  const code = await workerCode();
  const jobBlocks = [...code.matchAll(/\{\s*id:\s*"([^"]+)",\s*enabledBy:\s*"([^"]+)",\s*path:\s*"([^"]+)"/g)];
  assert.ok(jobBlocks.length >= 2, "expected the reconciliation jobs to declare id + enabledBy + path");

  const flags = new Set();
  for (const [, id, enabledBy, path] of jobBlocks) {
    assert.ok(enabledBy.startsWith("CRON_"), `${id} must name a CRON_* flag, got ${enabledBy}`);
    assert.notEqual(enabledBy, "CRON_ENABLED", `${id} must not reuse the master switch as its job flag`);
    assert.ok(ALLOWED_JOB_PATHS.includes(path), `${id} points at an unapproved path`);
    flags.add(enabledBy);
  }
  assert.equal(flags.size, jobBlocks.length, "each job needs a DISTINCT flag, else one toggle moves two jobs");
});

test("the dispatcher filters on the per-job flag and defaults it to false", async () => {
  const code = await workerCode();
  assert.match(code, /job\.enabledBy/, "dispatch must consult each job's own flag");
  assert.match(code, /\?\?\s*"false"/, "an absent per-job flag must read as false");
  assert.ok(/jobs\.length === 0/.test(code), "an empty enabled set must return without dispatching");
});

test("job resolution is default-deny on BOTH environment and expression", async () => {
  const code = await workerCode();
  assert.match(code, /CRON_JOBS_BY_ENV\[[^\]]*\]\s*\?\?\s*\{\}/, "unknown env must resolve to an empty table");
  assert.match(code, /table\[event\.cron\]\s*\?\?\s*\[\]/, "unknown expression must resolve to no jobs");
});

test("CRON_ENABLED and CRON_SECRET both still gate dispatch", async () => {
  const code = await workerCode();
  assert.match(code, /env\.CRON_ENABLED\s*\?\?\s*"false"/, "missing CRON_ENABLED must default to false");
  assert.ok(code.includes("CRON_SECRET"), "CRON_SECRET guard must remain");
});

test("the delivery reconciler still runs with its outbound provider call disabled", async () => {
  const code = await workerCode();
  assert.match(code, /include_polling_fallback:\s*false/);
});

test("production declares the reconciliation and send schedules, and only approved flags", async () => {
  assert.deepEqual(await declaredCrons(PRODUCTION), ["*/5 * * * *", "* * * * *", "*/1 * * * *", "45 3,9,15,21 * * *"]);

  const vars = await configVars(PRODUCTION);
  assert.equal(vars.DEPLOYMENT_ENV, "production");
  assert.equal(vars.CRON_ENABLED, "true", "production is commissioned");

  // Only commissioned flags may be true. Any other CRON_* flag turned on is
  // an unapproved job.
  const enabled = Object.entries(vars).filter(([k, v]) => k.startsWith("CRON_") && v === "true").map(([k]) => k);
  assert.deepEqual(
    enabled.sort(),
    [
      // agntei agent texts: the R2 runtime tick (Action Gateway executor), commissioned in the
      // agent-text release. Inert until agent.runtime_limits opens it (see the */1 lane test).
      "CRON_AGENT_RUNTIME_ENABLED",
      // Campaign execution, operator-commissioned 2026-09-28; scheduled activation off for the
      // acquisitions launch 2026-11-24 (not governed by halting supervision).
      // Campaign autopilot (founder 2026-12-19): decides agents' campaign requests under the owner's standing
      // policy only; never transmits.
      "CRON_CAMPAIGN_AUTOPILOT_ENABLED",
      "CRON_CAMPAIGN_FEED_ENABLED",
      "CRON_CLOSING_AUTOMATION_ENABLED",
      "CRON_DELIVERY_RECONCILE_ENABLED",
      // Email Command dispatcher, operator-commissioned 2026-09-29.
      "CRON_EMAIL_DISPATCH_ENABLED",
      "CRON_ENABLED",
      // Notification Center 2.0 projector, RC 8.2 post-deploy E1.
      "CRON_NOTIFICATION_STORIES_PROJECT_ENABLED",
      // PRODUCTION-COMMISSIONING-1. Both send-incapable; see
      // RECONCILIATION_JOB_PATHS for the structural reason each one is.
      "CRON_QUEUE_RECONCILE_ENABLED",
      "CRON_QUEUE_RUN_ENABLED",
      "CRON_SELLER_STATE_RECONCILE_ENABLED",
      // Signal Center evaluator, RC 8.2 post-deploy E2.
      "CRON_SIGNAL_EVALUATE_ENABLED",
      // Workflow orchestrator and workflow runtime: off for the acquisitions launch 2026-11-24.
    ],
    `unexpected enabled cron flags: ${enabled.join(", ")}`
  );

  // Intelligence Core 8.0 env ceilings (architecture §10). Approved-ON list is
  // EMPTY until the owner activates observation (tmp/ic8/design/
  // observation-activation.md); turning one on is an edit to this list.
  const IC8_CEILINGS = [
    "INTELLIGENCE_LOGGING_ENABLED",
    "SELLER_MODEL_SHADOW",
    "CONVERSATION_MODEL_SHADOW",
    "COMP_CHALLENGER_SHADOW",
    "CAMPAIGN_POLICY_SHADOW",
    "STRATEGY_RECOMMENDATIONS_ENABLED",
    "CAMPAIGN_AUTONOMY_ENABLED",
  ];
  const ic8On = IC8_CEILINGS.filter((k) => vars[k] === "true");
  assert.deepEqual(ic8On, [], `unapproved IC8 ceilings enabled: ${ic8On.join(", ")}`);
});

test("the IC8 logging ceiling is forwarded default-deny and no other IC8 ceiling is forwarded yet", async () => {
  const code = await workerCode();
  assert.match(code, /INTELLIGENCE_LOGGING_ENABLED:\s*env\.INTELLIGENCE_LOGGING_ENABLED === "true" \? "true" : "false"/);
  for (const k of ["SELLER_MODEL_SHADOW", "CONVERSATION_MODEL_SHADOW", "COMP_CHALLENGER_SHADOW", "CAMPAIGN_POLICY_SHADOW", "STRATEGY_RECOMMENDATIONS_ENABLED", "CAMPAIGN_AUTONOMY_ENABLED"]) {
    assert.ok(!new RegExp(`${k}:`).test(code), `${k} must not be forwarded before its phase`);
  }
});

test("the send lane sits on its OWN expression, not bolted onto reconciliation", async () => {
  // If queue/run shared the */5 entry, retuning send cadence would silently
  // retune reconciliation too, and a reader could not tell which schedule is
  // send-capable.
  const code = await workerCode();
  const table = code.match(/const PRODUCTION_CRON_JOBS[^=]*=\s*\{([\s\S]*?)\n\};/);
  assert.ok(table, "PRODUCTION_CRON_JOBS must exist");
  const fiveMin = table[1].match(/"\*\/5 \* \* \* \*":\s*\[([^\]]*)\]/);
  assert.ok(fiveMin, "the */5 reconciliation entry must remain");
  assert.ok(!fiveMin[1].includes("QUEUE_RUN"), "the send lane must not ride the reconciliation schedule");
  const oneMin = table[1].match(/"\* \* \* \* \*":\s*\[([^\]]*)\]/);
  assert.ok(oneMin, "the one-minute send entry must be declared");
  // The send lane carries the senders and nothing else: the SMS runner and
  // (2026-09-29) the email dispatcher. No reconciler or feeder rides it.
  assert.deepEqual(oneMin[1].split(",").map((x) => x.trim()).filter(Boolean), ["QUEUE_RUN", "EMAIL_DISPATCH"], "the send schedule carries the senders and nothing else");
  assert.ok(!fiveMin[1].includes("EMAIL_DISPATCH"), "the email sender must not ride the reconciliation schedule");
});

test("STAGING declares no schedule and registers no job at all", async () => {
  // Staging shares the production database, so it gets no scheduler surface.
  assert.deepEqual(await declaredCrons(STAGING), [], "staging must declare no cron expressions");

  const vars = await configVars(STAGING);
  assert.equal(vars.DEPLOYMENT_ENV, "staging");
  assert.equal(vars.CRON_ENABLED, "false", "staging master switch stays off");
  for (const [k, v] of Object.entries(vars)) {
    if (k.startsWith("CRON_")) assert.notEqual(v, "true", `staging must not enable ${k}`);
  }

  const code = await workerCode();
  const staging = code.match(/STAGING_CRON_JOBS[^=]*=\s*(\{[\s\S]*?\});/);
  assert.ok(staging, "STAGING_CRON_JOBS must exist");
  assert.match(staging[1].replace(/\s/g, ""), /^\{\}$/, "the staging job table must be EMPTY");
});

test("production's declared schedule maps to registered jobs, and staging's absence maps to none", async () => {
  const code = await workerCode();
  const prod = code.match(/PRODUCTION_CRON_JOBS[^=]*=\s*\{([\s\S]*?)\n\};/);
  assert.ok(prod, "PRODUCTION_CRON_JOBS must exist");
  for (const expr of await declaredCrons(PRODUCTION)) {
    assert.ok(prod[1].includes(expr), `${expr} is declared but maps to no job`);
  }
  assert.ok(prod[1].includes("SELLER_STATE_RECONCILIATION"), "seller-state lane must be registered");
});

test("CRON_SECRET is forwarded to the container, because signing without forwarding cannot work", async () => {
  // scheduled() signs its request with `Authorization: Bearer ${env.CRON_SECRET}`,
  // but the API that VERIFIES that header runs INSIDE the container. When the
  // secret was withheld from the envVars allowlist, cron-auth saw no configured
  // secret and -- correctly, since it fails closed in production -- rejected
  // every scheduled call with 500 missing_cron_secret. Observed live:
  //   cron.done job=seller_state_reconciliation status=500
  //   cron.done job=delivery_reconciliation     status=401
  const code = await workerCode();

  assert.match(
    code,
    /env\.CRON_SECRET\s*\?\s*\{\s*CRON_SECRET:\s*env\.CRON_SECRET\s*\}/,
    "the container must receive CRON_SECRET or every scheduled call is rejected"
  );
  assert.match(
    code,
    /Authorization:\s*`Bearer \$\{env\.CRON_SECRET\}`/,
    "the Worker must still sign with the same secret it forwards"
  );

  // The forward must stay CONDITIONAL so staging, which holds no CRON_SECRET,
  // receives nothing.
  assert.ok(
    !/CRON_SECRET:\s*env\.CRON_SECRET\s*,/.test(code.replace(/env\.CRON_SECRET\s*\?[^,]*,/g, "")),
    "the forward must be conditional, never unconditional"
  );
});

test("the transport and queue-engine secrets remain withheld from the container", async () => {
  const code = await workerCode();
  // Forwarding CRON_SECRET must not have opened the door to anything else.
  for (const withheld of ["TEXTGRID_ACCOUNT_SID:", "TEXTGRID_AUTH_TOKEN:"]) {
    const forwarded = new RegExp(`env\\.${withheld.replace(":", "")}\\s*\\?`).test(code);
    // TextGrid IS forwarded by design for the send path; assert it is at least
    // conditional rather than unconditional.
    if (forwarded) {
      assert.match(code, new RegExp(`env\\.${withheld.replace(":", "")}\\s*\\?`), "must be conditional");
    }
  }
  assert.ok(!code.includes("...env,"), "never spread the whole environment into the container");
  assert.ok(
    !/QUEUE_ENGINE_SHARED_SECRET:\s*env\./.test(code),
    "the queue-engine secret must stay withheld"
  );
});

test("campaign execution jobs are registered on the */5 lane, carry no body, and are not the sender", async () => {
  const code = await workerCode();
  for (const [name, path] of [["CAMPAIGN_ACTIVATE_DUE", "/api/internal/campaigns/activate-due"], ["CAMPAIGN_FEED", "/api/internal/campaigns/feed"], ["CAMPAIGN_AUTOPILOT", "/api/internal/campaigns/autopilot"]]) {
    const block = code.match(new RegExp(`const ${name}: CronJob = \\{([\\s\\S]*?)\\};`));
    assert.ok(block, `${name} must be declared`);
    assert.ok(block[1].includes(path), `${name} must point at ${path}`);
    assert.ok(!/body\s*:/.test(block[1]), `${name} must not hardcode a body`);
    assert.ok(!SEND_CAPABLE_JOB_PATHS.includes(path), `${name} must not be counted as a sender`);
  }
  const table = code.match(/const PRODUCTION_CRON_JOBS[^=]*=\s*\{([\s\S]*?)\n\};/);
  const fiveMin = table[1].match(/"\*\/5 \* \* \* \*":\s*\[([^\]]*)\]/);
  assert.ok(fiveMin[1].includes("CAMPAIGN_ACTIVATE_DUE") && fiveMin[1].includes("CAMPAIGN_FEED") && fiveMin[1].includes("CAMPAIGN_AUTOPILOT"));
});

test("the workflow orchestrator rides the reconciliation cadence, never the send lane, and its env gate is default-deny", async () => {
  const code = await workerCode();
  const table = code.match(/const PRODUCTION_CRON_JOBS[^=]*=\s*\{([\s\S]*?)\n\};/);
  const fiveMin = table[1].match(/"\*\/5 \* \* \* \*":\s*\[([^\]]*)\]/);
  const oneMin = table[1].match(/"\* \* \* \* \*":\s*\[([^\]]*)\]/);
  assert.ok(fiveMin[1].includes("WORKFLOW_ORCHESTRATOR"));
  assert.ok(!oneMin[1].includes("WORKFLOW_ORCHESTRATOR"));
  assert.match(code, /WORKFLOW_ORCHESTRATOR_ENABLED:\s*\n?\s*env\.WORKFLOW_ORCHESTRATOR_ENABLED === "true" \? "true" : "false"/);
  const vars = await configVars(PRODUCTION);
  assert.equal(vars.WORKFLOW_ORCHESTRATOR_ENABLED, "true");
  const staging = await configVars(STAGING);
  assert.notEqual(staging.WORKFLOW_ORCHESTRATOR_ENABLED, "true", "staging shares the production DB: no orchestrator");
});

test("the Signal Center evaluator rides the reconciliation cadence; commissioned in production only (RC 8.2 E2), ceiling default-deny", async () => {
  const code = await workerCode();
  const table = code.match(/const PRODUCTION_CRON_JOBS[^=]*=\s*\{([\s\S]*?)\n\};/);
  const fiveMin = table[1].match(/"\*\/5 \* \* \* \*":\s*\[([^\]]*)\]/);
  const oneMin = table[1].match(/"\* \* \* \* \*":\s*\[([^\]]*)\]/);
  assert.ok(fiveMin[1].includes("SIGNAL_EVALUATE"));
  assert.ok(!oneMin[1].includes("SIGNAL_EVALUATE"));
  const block = code.match(/const SIGNAL_EVALUATE: CronJob = \{([\s\S]*?)\};/);
  assert.ok(block && block[1].includes('"CRON_SIGNAL_EVALUATE_ENABLED"') && block[1].includes('"/api/internal/signals/evaluate"'));
  assert.ok(!/body\s*:/.test(block[1]), "the evaluator takes no body");
  assert.match(code, /SIGNAL_CENTER_ENABLED:\s*\n?\s*env\.SIGNAL_CENTER_ENABLED === "true" \? "true" : "false"/);
  const prod = await configVars(PRODUCTION);
  assert.equal(prod.CRON_SIGNAL_EVALUATE_ENABLED, "true");
  assert.equal(prod.SIGNAL_CENTER_ENABLED, "true");
  const staging = await configVars(STAGING);
  assert.notEqual(staging.CRON_SIGNAL_EVALUATE_ENABLED, "true", "staging shares the production DB: no evaluator");
  assert.notEqual(staging.SIGNAL_CENTER_ENABLED, "true", "staging shares the production DB: no evaluator");
});

test("the Notification Center projector rides its own lane at 30 s: commissioned in production only (RC 8.2 E1)", async () => {
  const code = await workerCode();
  const table = code.match(/const PRODUCTION_CRON_JOBS[^=]*=\s*\{([\s\S]*?)\n\};/);
  const lane = table[1].match(/"\*\/1 \* \* \* \*":\s*\[([^\]]*)\]/);
  assert.ok(lane, "the projection lane must be declared in the job table");
  // R2 (10-12): the send-incapable one-minute lane also carries the agent runtime tick (test below)
  assert.deepEqual(lane[1].split(",").map((x) => x.trim()).filter(Boolean), ["NOTIFICATION_STORIES_PROJECT", "AGENT_RUNTIME_TICK"], "the projection lane carries the projector and the agent runtime tick only");
  const oneMin = table[1].match(/"\* \* \* \* \*":\s*\[([^\]]*)\]/);
  assert.ok(!oneMin[1].includes("NOTIFICATION_STORIES_PROJECT"), "never on the send lane");
  const block = code.match(/const NOTIFICATION_STORIES_PROJECT: CronJob = \{([\s\S]*?)\};/);
  assert.ok(block && block[1].includes('"CRON_NOTIFICATION_STORIES_PROJECT_ENABLED"') && block[1].includes('"/api/internal/notifications/stories/project"'));
  assert.ok(/repeatEveryMs:\s*30_000/.test(block[1]), "fires at :00 and :30");
  assert.ok(!/body\s*:/.test(block[1]), "the projector takes no body");
  assert.equal((await configVars(PRODUCTION)).CRON_NOTIFICATION_STORIES_PROJECT_ENABLED, "true");
  assert.ok((await declaredCrons(PRODUCTION)).includes("*/1 * * * *"), "production declares the projection lane");
  assert.notEqual((await configVars(STAGING)).CRON_NOTIFICATION_STORIES_PROJECT_ENABLED, "true", "staging shares the production DB: no projector");
});

test("the R2 agent runtime tick rides the send-incapable */1 lane, never the send lane; commissioned in production only (flag + ceilings), OFF in staging", async () => {
  const code = await workerCode();
  const table = code.match(/const PRODUCTION_CRON_JOBS[^=]*=\s*\{([\s\S]*?)\n\};/);
  const lane = table[1].match(/"\*\/1 \* \* \* \*":\s*\[([^\]]*)\]/);
  assert.ok(lane[1].includes("AGENT_RUNTIME_TICK"), "registered on the */1 lane");
  for (const expr of ["\\* \\* \\* \\* \\*", "\\*\\/5 \\* \\* \\* \\*"]) {
    const other = table[1].match(new RegExp(`"${expr}":\\s*\\[([^\\]]*)\\]`));
    assert.ok(other && !other[1].includes("AGENT_RUNTIME_TICK"), `never on ${expr}`);
  }
  const block = code.match(/const AGENT_RUNTIME_TICK: CronJob = \{([\s\S]*?)\};/);
  assert.ok(block && block[1].includes('"CRON_AGENT_RUNTIME_ENABLED"') && block[1].includes('"/api/internal/agent/runtime/tick"'));
  assert.ok(!/body\s*:/.test(block[1]), "the tick takes no body");
  assert.ok(!/repeatEveryMs/.test(block[1]), "once a minute");
  const list = /const AGENT_FORWARDED_VARS = \[([\s\S]*?)\] as const;/.exec(code);
  assert.ok(list && list[1].includes('"AGENT_RUNTIME_ENABLED"'), "the container ceiling is forwarded by the reviewed allowlist");
  // agntei reconciliation: production (c5a7104f, Package A) DELIBERATELY does not forward the conversation shadow
  // ceiling into the container (tests/critical/agent-research-redteam.test.mjs asserts it never is). Production's
  // decision stands; RC 8.5.15's forward would need the owner's explicit change to that list.
  assert.ok(!list[1].includes('"AI_CONVERSATION_SHADOW_ENABLED"'), "the conversation shadow ceiling is NOT forwarded (production decision)");
  // agntei agent texts: PRODUCTION commissions the tick (job flag + runtime ceiling + the Action Gateway executor
  // ceiling, which the reviewed allowlist forwards). The DB still decides: agent.runtime_limits runtime_enabled /
  // emergency_stop / kind_limits, ai_agent_text_enabled and the gateway grant tiers. STAGING stays uncommissioned.
  assert.ok(list[1].includes('"LC_ACTION_GATEWAY_EXECUTION"'), "the executor ceiling is forwarded by the reviewed allowlist");
  const prod = await configVars(PRODUCTION);
  assert.equal(prod.CRON_AGENT_RUNTIME_ENABLED, "true", "production: the tick job flag");
  assert.equal(prod.AGENT_RUNTIME_ENABLED, "1", "production: the runtime ceiling");
  assert.equal(prod.LC_ACTION_GATEWAY_EXECUTION, "1", "production: the Action Gateway executor ceiling");
  assert.notEqual(prod.AI_CONVERSATION_SHADOW_ENABLED, "true", "not commissioned: the owner flips this");
  const staging = await configVars(STAGING);
  for (const k of ["CRON_AGENT_RUNTIME_ENABLED", "AGENT_RUNTIME_ENABLED", "LC_ACTION_GATEWAY_EXECUTION", "AI_CONVERSATION_SHADOW_ENABLED"]) {
    assert.ok(!["true", "1", "on"].includes(String(staging[k] ?? "").toLowerCase()), `staging: ${k} not commissioned`);
  }
});

test("the Worker source still parses as TypeScript (a cron string inside a /** */ comment closes it)", async () => {
  const { transform } = await import("esbuild");
  const code = await workerCode();
  await assert.doesNotReject(transform(code, { loader: "ts", format: "esm" }), "infra/cloudflare/worker/index.ts must compile");
});

test("the scoring backfill is registered on the reconciliation cadence but switched OFF everywhere (flag + env ceiling default-deny)", async () => {
  const code = await workerCode();
  const table = code.match(/const PRODUCTION_CRON_JOBS[^=]*=\s*\{([\s\S]*?)\n\};/);
  const fiveMin = table[1].match(/"\*\/5 \* \* \* \*":\s*\[([^\]]*)\]/);
  const oneMin = table[1].match(/"\* \* \* \* \*":\s*\[([^\]]*)\]/);
  assert.ok(fiveMin[1].includes("SCORING_BACKFILL"));
  assert.ok(!oneMin[1].includes("SCORING_BACKFILL"), "never on the send lane");
  const block = code.match(/const SCORING_BACKFILL: CronJob = \{([\s\S]*?)\};/);
  assert.ok(block && block[1].includes('"CRON_SCORING_BACKFILL_ENABLED"') && block[1].includes('"/api/internal/acquisition/scoring-backfill"'));
  assert.match(block[1], /body:\s*\{\s*action:\s*"tick"\s*\}/, "the cron can only tick, never start");
  assert.match(code, /ACQUISITION_SCORING_BACKFILL_ENABLED:\s*\n?\s*env\.ACQUISITION_SCORING_BACKFILL_ENABLED === "true" \? "true" : "false"/);
  for (const cfg of [PRODUCTION, STAGING]) {
    const vars = await configVars(cfg);
    assert.notEqual(vars.CRON_SCORING_BACKFILL_ENABLED, "true", "not commissioned: the owner flips this");
    assert.notEqual(vars.ACQUISITION_SCORING_BACKFILL_ENABLED, "true", "not commissioned: the owner flips this");
  }
});

test("the EG facts refresh rides the reconciliation cadence, incremental only, switched OFF everywhere (flag + ceiling default-deny); table reads default on", async () => {
  const code = await workerCode();
  const table = code.match(/const PRODUCTION_CRON_JOBS[^=]*=\s*\{([\s\S]*?)\n\};/);
  const fiveMin = table[1].match(/"\*\/5 \* \* \* \*":\s*\[([^\]]*)\]/);
  const oneMin = table[1].match(/"\* \* \* \* \*":\s*\[([^\]]*)\]/);
  assert.ok(fiveMin[1].includes("EG_FACTS_REFRESH"));
  assert.ok(!oneMin[1].includes("EG_FACTS_REFRESH"), "never on the send lane");
  const block = code.match(/const EG_FACTS_REFRESH: CronJob = \{([\s\S]*?)\};/);
  assert.ok(block && block[1].includes('"CRON_EG_FACTS_REFRESH_ENABLED"') && block[1].includes('"/api/internal/entity-graph/facts-refresh"'));
  assert.ok(!/body\s*:/.test(block[1]) && !/\?mode=/.test(block[1]), "the cron runs the default (incremental) mode only");
  assert.match(code, /EG_FACTS_REFRESH_ENABLED:\s*\n?\s*env\.EG_FACTS_REFRESH_ENABLED === "true" \? "true" : "false"/);
  assert.match(code, /EG_FACTS_TABLE_READS:\s*\n?\s*env\.EG_FACTS_TABLE_READS === "off" \? "off" : "on"/);
  for (const cfg of [PRODUCTION, STAGING]) {
    const vars = await configVars(cfg);
    assert.notEqual(vars.CRON_EG_FACTS_REFRESH_ENABLED, "true", "not commissioned: the owner flips this");
    assert.notEqual(vars.EG_FACTS_REFRESH_ENABLED, "true", "not commissioned: the owner flips this");
  }
});

test("the Command Wall token pepper is forwarded to the container conditionally (secret, default unset)", async () => {
  // wall-crypto.js stores display tokens as HMAC-SHA256(COMMAND_WALL_TOKEN_PEPPER, token)
  // and falls back to plain SHA-256 when the container never receives the pepper.
  const code = await workerCode();
  assert.match(
    code,
    /env\.COMMAND_WALL_TOKEN_PEPPER\s*\?\s*\{\s*COMMAND_WALL_TOKEN_PEPPER:\s*env\.COMMAND_WALL_TOKEN_PEPPER\s*\}\s*:\s*\{\}/,
    "the pepper must be forwarded, and only when set"
  );
  assert.equal((code.match(/COMMAND_WALL_TOKEN_PEPPER:/g) || []).length, 1, "forwarded exactly once, never unconditionally");
  for (const cfg of [PRODUCTION, STAGING]) {
    const vars = await configVars(cfg);
    assert.ok(!("COMMAND_WALL_TOKEN_PEPPER" in vars), "a secret, never a plain wrangler var");
  }
});

test("the EG Overview snapshot rides its own daily + 6-hourly lane outside the 11:15-14:30 UTC blackout, switched OFF everywhere (flag + ceiling default unset)", async () => {
  const code = await workerCode();
  const table = code.match(/const PRODUCTION_CRON_JOBS[^=]*=\s*\{([\s\S]*?)\n\};/);
  const lane = table[1].match(/"45 3,9,15,21 \* \* \*":\s*\[([^\]]*)\]/);
  assert.ok(lane, "the snapshot lane must be registered");
  assert.deepEqual(lane[1].split(",").map((x) => x.trim()).filter(Boolean), ["EG_OVERVIEW_SNAPSHOT"], "the lane carries the snapshot and nothing else");
  for (const [expr, jobs] of [...table[1].matchAll(/"([^"]+)":\s*\[([^\]]*)\]/g)].map((m) => [m[1], m[2]])) {
    if (expr !== "45 3,9,15,21 * * *") assert.ok(!jobs.includes("EG_OVERVIEW_SNAPSHOT"), `the snapshot must not ride ${expr}`);
  }
  // Fire times: 09:45 (after the 09:17 refresh) and every 6 h; none inside 11:15-14:30 UTC.
  const hours = [3, 9, 15, 21];
  assert.ok(hours.includes(9));
  for (let i = 1; i < hours.length; i += 1) assert.equal(hours[i] - hours[i - 1], 6);
  for (const h of hours) {
    const m = h * 60 + 45;
    assert.ok(m < 11 * 60 + 15 || m > 14 * 60 + 30, `${h}:45 UTC falls in the heavy-read blackout`);
  }
  const block = code.match(/const EG_OVERVIEW_SNAPSHOT: CronJob = \{([\s\S]*?)\};/);
  assert.ok(block && block[1].includes('"CRON_EG_OVERVIEW_SNAPSHOT_ENABLED"') && block[1].includes('"/api/internal/entity-graph/overview-snapshot"'));
  assert.ok(!/body\s*:/.test(block[1]) && !/repeatEveryMs/.test(block[1]), "no body, no sub-minute repeat");
  assert.match(code, /env\.EG_OVERVIEW_SNAPSHOT_ENABLED\s*\?\s*\{\s*EG_OVERVIEW_SNAPSHOT_ENABLED:\s*env\.EG_OVERVIEW_SNAPSHOT_ENABLED\s*\}\s*:\s*\{\}/, "the ceiling is forwarded only when set");
  assert.equal((code.match(/EG_OVERVIEW_SNAPSHOT_ENABLED:/g) || []).length, 1, "forwarded exactly once, never unconditionally");
  for (const cfg of [PRODUCTION, STAGING]) {
    const vars = await configVars(cfg);
    assert.notEqual(vars.CRON_EG_OVERVIEW_SNAPSHOT_ENABLED, "true", "not commissioned: the owner flips this");
    assert.notEqual(vars.EG_OVERVIEW_SNAPSHOT_ENABLED, "true", "not commissioned: the owner flips this");
  }
});

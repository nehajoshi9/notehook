import fs from 'node:fs';
import path from 'node:path';
import {
  assembleNotehookPrompt,
  generateNotehookResponse,
  getReferencedPagesFromPrompt,
  TokenUsageMetadata,
} from '../lib/ai-notehook';
import { Page, AISettings } from '../lib/types';

function loadEnvLocal(): Record<string, string> {
  const envPath = path.resolve(process.cwd(), '.env.local');
  const vars: Record<string, string> = {};
  if (!fs.existsSync(envPath)) return vars;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
    vars[key] = val;
  }
  return vars;
}

const envVars = loadEnvLocal();
const API_KEY =
  process.env.GEMINI_API_KEY ||
  process.env.NEXT_PUBLIC_GEMINI_API_KEY ||
  envVars.GEMINI_API_KEY ||
  envVars.NEXT_PUBLIC_GEMINI_API_KEY ||
  '';

// Standard ~4 chars/token approximation for offline simulation (Gemini Flash implicit cache floor = 1024 tokens)
const IMPLICIT_CACHE_MIN_TOKENS = 1024;
function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

function estimatePayloadTokens(payload: { system_instruction?: any; contents: Array<{ role: string; parts: Array<{ text: string }> }> }): number {
  const sysText: string = payload.system_instruction?.parts?.map((p: any) => p.text || '').join('') || '';
  let total = estimateTokens(sysText);
  for (const c of payload.contents) {
    total += 4; // role + framing overhead
    for (const part of c.parts) {
      total += estimateTokens(part.text || '');
    }
  }
  return total;
}

/**
 * Computes exact byte-for-byte shared leading prefix tokens between the current request
 * and the immediately preceding request (modeling Gemini implicit KV prefix caching).
 */
function computeExactSharedPrefixTokens(
  prev: { cachedSystemPrompt: string; geminiContents: Array<{ role: string; parts: Array<{ text: string }> }> } | null,
  curr: { cachedSystemPrompt: string; geminiContents: Array<{ role: string; parts: Array<{ text: string }> }> }
): number {
  if (!prev) return 0;

  let sharedTokens = 0;

  // 1. System instruction (Tiers 1 + 2 + 3) must match byte-for-byte before contents can match
  if (prev.cachedSystemPrompt !== curr.cachedSystemPrompt) {
    // Even if system_instruction diverged partially (e.g. Tier 3 changed while Tiers 1+2 stayed identical),
    // compute common leading character prefix
    let i = 0;
    const maxLen = Math.min(prev.cachedSystemPrompt.length, curr.cachedSystemPrompt.length);
    while (i < maxLen && prev.cachedSystemPrompt[i] === curr.cachedSystemPrompt[i]) i++;
    sharedTokens = estimateTokens(curr.cachedSystemPrompt.slice(0, i));
    return sharedTokens >= IMPLICIT_CACHE_MIN_TOKENS ? sharedTokens : 0;
  }

  sharedTokens += estimateTokens(curr.cachedSystemPrompt);

  // 2. Leading contents turns (Tier 5 history) match sequentially until first divergence
  const maxTurns = Math.min(prev.geminiContents.length, curr.geminiContents.length);
  for (let idx = 0; idx < maxTurns; idx++) {
    const pMsg = prev.geminiContents[idx];
    const cMsg = curr.geminiContents[idx];
    const pText = pMsg.parts.map((p) => p.text).join('');
    const cText = cMsg.parts.map((p) => p.text).join('');
    if (pMsg.role === cMsg.role && pText === cText) {
      sharedTokens += 4 + estimateTokens(cText);
    } else {
      break;
    }
  }

  return sharedTokens >= IMPLICIT_CACHE_MIN_TOKENS ? sharedTokens : 0;
}

function buildWorkspaceKnowledgePages(): Page[] {
  const baseTime = '2026-10-01T09:00:00.000Z';
  const makeSpec = (title: string, domain: string, details: string[]): string =>
    `${title} Architecture Specification (${domain})\n\n` +
    details.map((d, i) => `${i + 1}. ${d}`).join('\n') +
    `\n\nOperational Invariants:\n- All writes must emit structured telemetry with workspace_id, trace_id, and latency_ms.\n- Retries use capped exponential backoff (base 100ms, max 5s, full jitter) with idempotency keys.\n- Schema migrations must be strictly expand-and-contract to preserve zero-downtime rollouts.\n- P99 latency budget is 120ms for synchronous read paths and 450ms for write paths under peak load.`;

  return [
    {
      id: 'ent-auth',
      short_id: 'e1',
      type: 'entity',
      title: 'Auth Service',
      content: makeSpec('Auth Service', 'Identity & Session Layer', [
        'Handles OAuth2 PKCE login via Google and GitHub with Supabase Auth session cookies.',
        'Issues short-lived JWT access tokens (15m TTL) paired with rotating refresh tokens stored in HttpOnly Secure cookies.',
        'Enforces tenant isolation via PostgreSQL Row-Level Security policies keyed on auth.uid().',
        'Supports device-bound session revocation and refresh-token reuse detection with automatic family invalidation.',
        'Middleware validates token signature locally using cached JWKS keys refreshed every 10 minutes.',
      ]),
      canonical_version_id: 'v-auth-2',
      versions: [
        {
          id: 'v-auth-1',
          entity_id: 'ent-auth',
          version_num: 1,
          title: 'v1 Legacy Cookie Sessions',
          content: 'Initial opaque session tokens validated against Redis on every request.',
          created_at: baseTime,
          is_canonical: false,
        },
        {
          id: 'v-auth-2',
          entity_id: 'ent-auth',
          version_num: 2,
          title: 'v2 Stateless JWT + Refresh Rotation',
          content:
            'Migrated to asymmetric Ed25519 JWTs with 15-minute expiry, rotating refresh families, and local JWKS verification in Next.js edge middleware. Eliminated Redis hop on read requests and reduced auth overhead from 14ms to 0.8ms P95.',
          created_at: baseTime,
          updated_at: baseTime,
          is_canonical: true,
        },
      ],
      created_at: baseTime,
      updated_at: baseTime,
    },
    {
      id: 'ent-db-pool',
      short_id: 'e2',
      type: 'entity',
      title: 'Postgres Connection Pool',
      content: makeSpec('Postgres Connection Pool', 'Persistence & Pooling', [
        'Uses PgBouncer in transaction pooling mode in front of primary PostgreSQL 16 instance.',
        'Hard cap of 20 active connections per serverless region to avoid exhausting max_connections.',
        'Prepared statements are disabled in transaction mode; queries use parameterized unnamed statements.',
        'Read-heavy analytics and backlink queries route to an async read replica with <500ms lag SLO.',
        'Idle transactions exceeding 10 seconds are terminated via idle_in_transaction_session_timeout.',
      ]),
      created_at: baseTime,
      updated_at: baseTime,
    },
    {
      id: 'ent-billing',
      short_id: 'e3',
      type: 'entity',
      title: 'Billing Microservice',
      content: makeSpec('Billing Microservice', 'Subscriptions & Metering', [
        'Integrates with Stripe Billing using PaymentIntents and Checkout Sessions for seat-based plans.',
        'Maintains an append-only ledger table (billing_events) for invoice reconciliation and auditability.',
        'Usage metering aggregates API token counts per workspace in 5-minute tumbling windows before flushing to Stripe.',
        'Grace period policy grants 72 hours of read-write access after invoice.payment_failed before soft-locking writes.',
        'Proration calculations run server-side during mid-cycle upgrades and emit invoice preview payloads.',
      ]),
      created_at: baseTime,
      updated_at: baseTime,
    },
    {
      id: 'ent-rate-limiter',
      short_id: 'e4',
      type: 'entity',
      title: 'Rate Limiter',
      content: makeSpec('Rate Limiter', 'API Protection & Quotas', [
        'Implements a sliding-window token bucket in Upstash Redis using atomic Lua scripts.',
        'Tiered limits: 60 req/min for Free workspaces, 300 req/min for Pro, and 1,500 req/min for Enterprise.',
        'Separates LLM streaming endpoints from lightweight metadata CRUD endpoints into distinct quota buckets.',
        'Returns standard RateLimit-Limit, RateLimit-Remaining, and Retry-After headers on HTTP 429 responses.',
        'Fails open for read endpoints during Redis outage while applying in-memory per-instance fallback caps for LLM routes.',
      ]),
      created_at: baseTime,
      updated_at: baseTime,
    },
    {
      id: 'ent-webhooks',
      short_id: 'e5',
      type: 'entity',
      title: 'Webhook Dispatcher',
      content: makeSpec('Webhook Dispatcher', 'Outbound Event Delivery', [
        'Signs every outbound JSON payload using HMAC-SHA256 with per-endpoint rotating signing secrets.',
        'Delivers events asynchronously via a durable Postgres-backed outbox queue polled by worker replicas.',
        'Enforces a 5-second connect+read timeout per attempt and retries up to 8 times over 24 hours.',
        'Automatically circuit-breaks endpoints with >95% failure rate over 50 consecutive deliveries and emails workspace admins.',
        'Supports replay of dead-lettered events by event_id or time window from the workspace settings UI.',
      ]),
      created_at: baseTime,
      updated_at: baseTime,
    },
    {
      id: 'ent-search',
      short_id: 'e6',
      type: 'entity',
      title: 'Search Index',
      content: makeSpec('Search Index', 'Full-Text & Backlink Retrieval', [
        'Combines PostgreSQL tsvector GIN indexes with client-side O(L) Trie matching for instant mention lookup.',
        'Ranks exact short_id matches (e.g. e1, d2) above prefix title matches and body substring matches.',
        'Maintains materialized snippet offsets so backlink cards highlight exact mention spans without rescanning full docs.',
        'Excludes archived workspaces and soft-deleted pages via partial index predicates.',
        'Reindexes modified entity canonical versions synchronously inside the page update transaction.',
      ]),
      created_at: baseTime,
      updated_at: baseTime,
    },
    {
      id: 'ent-event-bus',
      short_id: 'e7',
      type: 'entity',
      title: 'Event Bus',
      content: makeSpec('Event Bus', 'Internal Domain Events', [
        'Transports domain events (page.updated, version.promoted, todo.completed) across internal workers.',
        'Uses transactional outbox pattern so database mutations and event publication commit atomically.',
        'Consumers must be strictly idempotent using event_id deduplication tables with 7-day retention.',
        'Partitioned by workspace_id to preserve causal ordering for edits within the same workspace.',
        'Exposes lag metrics per consumer group and alerts when queue depth exceeds 5,000 pending events.',
      ]),
      created_at: baseTime,
      updated_at: baseTime,
    },
    {
      id: 'ent-sync',
      short_id: 'e8',
      type: 'entity',
      title: 'Sync Engine',
      content: makeSpec('Sync Engine', 'Local-First Replication', [
        'Persists workspace state optimistically to localStorage and debounces Supabase upserts by 300ms.',
        'Resolves concurrent multi-tab edits using per-page updated_at timestamps with deterministic merge rules.',
        'Deduplicates default onboarding notes during initial sign-in hydration so workspaces never double-seed.',
        'Batches bulk page deletions via Supabase .in() queries to avoid N+1 network round trips.',
        'Queues offline mutations in memory and flushes sequentially once navigator.onLine transitions to true.',
      ]),
      created_at: baseTime,
      updated_at: baseTime,
    },
    {
      id: 'ent-notifier',
      short_id: 'e9',
      type: 'entity',
      title: 'Notification Worker',
      content: makeSpec('Notification Worker', 'Alerts & Digests', [
        'Batches non-urgent workspace mentions into hourly email digests to prevent notification fatigue.',
        'Routes critical billing failures and webhook circuit-breaker alerts through immediate transactional email.',
        'Respects per-user quiet hours and channel preferences stored in user_notification_prefs.',
        'Tracks delivery bounces and suppresses repeat sends to hard-bounced addresses automatically.',
        'Templates are versioned as React Email components rendered on demand in background workers.',
      ]),
      created_at: baseTime,
      updated_at: baseTime,
    },
    {
      id: 'ent-telemetry',
      short_id: 'e10',
      type: 'entity',
      title: 'Telemetry Pipeline',
      content: makeSpec('Telemetry Pipeline', 'Observability & Cost Tracking', [
        'Captures per-turn promptTokenCount, cachedContentTokenCount, and candidatesTokenCount from LLM SSE streams.',
        'Samples 100% of error traces and 10% of nominal traces via OpenTelemetry OTLP exporter.',
        'Computes rolling P50/P95/P99 time-to-first-token (TTFT) and prefix cache-hit ratios per model.',
        'Redacts raw user prompt content and API keys before emitting structured logs to storage.',
        'Feeds cost dashboards alerting if daily uncached token spend deviates >30% above 7-day baseline.',
      ]),
      created_at: baseTime,
      updated_at: baseTime,
    },
    {
      id: 'dec-1',
      short_id: 'd1',
      type: 'decision',
      title: 'Cap Postgres pool at 20 per region',
      content:
        'Decision: Cap PgBouncer pool at 20 connections per region to stay safely below the 100-connection database limit across 4 serverless regions with 20 connections reserved for migrations and admin access.',
      created_at: baseTime,
      updated_at: baseTime,
    },
    {
      id: 'dec-2',
      short_id: 'd2',
      type: 'decision',
      title: 'Use transactional outbox over dual writes',
      content:
        'Decision: All domain events must be written to the Postgres outbox table in the same transaction as state changes instead of dual-writing directly to the broker, preventing lost events on worker crash.',
      created_at: baseTime,
      updated_at: baseTime,
    },
    {
      id: 'dec-3',
      short_id: 'd3',
      type: 'decision',
      title: 'Keep human notes strictly isolated from AI',
      content:
        'Decision: AI responses may cross-reference [@note: ...] pages as read-only context, but automated extraction must never mutate or overwrite human scratchpad notes.',
      created_at: baseTime,
      updated_at: baseTime,
    },
    {
      id: 'note-1',
      short_id: 'n1',
      type: 'note',
      title: 'Q4 Reliability Launch Checklist',
      content:
        'Pre-launch notes:\n- Verify Stripe webhook signature rotation runbook.\n- Load test PgBouncer failover under 200 concurrent SSE streams.\n- Confirm Redis fail-open path does not leak unthrottled LLM traffic.\n- Audit cache-hit ratio on 15+ turn conversations after chunked eviction lands.',
      created_at: baseTime,
      updated_at: baseTime,
    },
    {
      id: 'note-2',
      short_id: 'n2',
      type: 'note',
      title: 'Customer Enterprise Requirements',
      content:
        'Notes from design partner calls:\n- Need HMAC webhook replay for at least 24 hours.\n- Need deterministic entity versioning so specs can be cited by exact version (e.g. e1.2).\n- Require clear audit trail of architectural decisions separated from open tasks.',
      created_at: baseTime,
      updated_at: baseTime,
    },
    // Additional workspace pages (total 25, matching Tier 2 Top-25 Catalogue)
    ...Array.from({ length: 10 }, (_, idx) => {
      const n = idx + 11;
      const domains = [
        ['Audit Log Store', 'Compliance & Immutable Trails'],
        ['Feature Flag Service', 'Progressive Rollouts'],
        ['Export Worker', 'Markdown & PDF Snapshots'],
        ['Tenant Provisioner', 'Workspace Onboarding'],
        ['Media Asset Proxy', 'Signed URLs & CDN'],
        ['API Gateway', 'Edge Routing & TLS'],
        ['Job Scheduler', 'Cron & Deferred Tasks'],
        ['Permissions Matrix', 'RBAC & Collaborator Roles'],
        ['Migration Runner', 'Zero-Downtime Schema Releases'],
        ['Disaster Recovery Plan', 'Backup & Point-in-Time Restore'],
      ][idx];
      return {
        id: `ent-extra-${n}`,
        short_id: `e${n}`,
        type: 'entity' as const,
        title: domains[0],
        content: makeSpec(domains[0], domains[1], [
          `Owns core runtime responsibilities for ${domains[1]} across multi-tenant workspaces.`,
          `Validates workspace_id ownership against PostgreSQL RLS before reading or mutating state.`,
          `Emits Prometheus latency histograms and structured JSON logs correlated by request_id.`,
          `Maintains automated contract tests verifying backwards compatibility across rolling deploys.`,
          `Documents runbook escalation thresholds and automated rollback triggers on error-rate spikes.`,
        ]),
        created_at: baseTime,
        updated_at: baseTime,
      };
    }),
  ];
}

// 30 realistic multi-turn architectural prompts (exercises dedup + 8-by-8 eviction at turns 17 & 25)
const BENCHMARK_PROMPTS: string[] = [
  'Review [@Auth Service] and [@Postgres Connection Pool] together — any bottleneck during login spikes?',
  'Now check [@Billing Microservice] against [@Auth Service]: how should seat upgrades propagate to active JWTs?',
  'How does [@Rate Limiter] protect the SSE endpoints when [@Billing Microservice] downgrades a workspace?',
  'Walk through the failure mode if [@Webhook Dispatcher] retries collide with [@Billing Microservice] invoice webhooks.',
  'Given [@Rate Limiter] fails open on reads, what protects [@Postgres Connection Pool] during a Redis outage?',
  'Should [@Event Bus] carry [@Billing Microservice] usage flushes, or keep them synchronous?',
  'Check [@d2] and [@Event Bus]: how do we guarantee ordering when [@Webhook Dispatcher] fans out retries?',
  'Does [@Sync Engine] conflict with [@Auth Service] refresh rotation when multiple browser tabs are open?',
  'Revisiting [@Rate Limiter] and [@Billing Microservice]: give me 3 concise edge cases for grace-period writes.',
  'How does [@Telemetry Pipeline] track cache hits without logging raw prompts? Keep it to 4 bullet points.',
  'Compare [@Webhook Dispatcher] dead-letter replay against the enterprise ask in [@n2].',
  'Verify [@d1] still holds if [@Event Bus] outbox pollers open 2 connections per replica.',
  'Quick check on [@Auth Service] + [@Sync Engine]: what happens if a refresh token family is revoked mid-edit?',
  'Cross-check [@n1] against [@Rate Limiter], [@Webhook Dispatcher], and [@Postgres Connection Pool] — what is still missing?',
  'Summarize the top 3 launch risks across [@Billing Microservice], [@Event Bus], and [@Telemetry Pipeline] in 5 lines.',
  'Now review [@Search Index] reindexing cost when [@Sync Engine] flushes batched edits during reconnection.',
  'Check how [@Notification Worker] interacts with [@Webhook Dispatcher] circuit-breaker alerts without duplicate emails.',
  'Re-verify [@Billing Microservice] grace period against [@Rate Limiter] free-tier fallback caps.',
  'Check [@Auth Service] JWKS cache refresh behavior if [@Telemetry Pipeline] reports elevated 401 rates.',
  'Final go/no-go checklist combining [@n1], [@d1], and [@d2] before production cutover.',
  'Going deeper on [@Event Bus] backpressure: what happens to [@Webhook Dispatcher] when queue depth hits 5,000?',
  'Compare [@Sync Engine] offline queue ordering against [@d2] transactional outbox guarantees.',
  'Check [@Billing Microservice] proration edge case when [@Rate Limiter] throttles the upgrade callback.',
  'Verify [@Auth Service] device revocation with [@Sync Engine] multi-tab localStorage hydration.',
  'Revisiting [@Postgres Connection Pool] and [@d1]: should read replicas handle [@Search Index] queries?',
  'Audit [@Telemetry Pipeline] 10% sampling against [@Webhook Dispatcher] circuit-breaker debugging needs.',
  'Check if [@Notification Worker] hourly digests can batch [@Billing Microservice] grace-period reminders safely.',
  'Compare [@n2] enterprise audit requirements with [@Auth Service] and [@Webhook Dispatcher] logging.',
  'Review [@Rate Limiter] per-instance fallback caps when [@Postgres Connection Pool] is near 20 connections.',
  'Produce the final post-review sign-off summary referencing [@d1], [@d2], and [@n1].',
];

// Realistic ~130-word simulated model response for offline replay
function makeDeterministicReply(turnNum: number, prompt: string): string {
  return (
    `Analysis for Turn ${turnNum} ("${prompt.slice(0, 60)}..."):\n\n` +
    `- **Primary Constraint:** Keep synchronous writes bounded under the 450ms P99 budget and preserve idempotency keys across retries.\n` +
    `- **Concurrency & Isolation:** Transaction pooling enforces unnamed statements while row-level security scopes reads cleanly per workspace.\n` +
    `- **Failure Handling:** Emit structured trace metrics (workspace_id, trace_id, latency_ms) and rely on the transactional outbox so retries remain deterministic without duplicate side effects.\n` +
    `- **Recommendation:** Validate under load with 200 concurrent SSE connections before raising per-region concurrency limits.`
  );
}

// Naive Baseline A: dumps full workspace knowledge base into system prompt + unbounded full history
function buildNaiveFullWorkspacePayload(
  userPrompt: string,
  allPages: Page[],
  pastTurns: Page[]
) {
  const knowledgeDocs = allPages
    .filter((p) => p.type !== 'message')
    .map((p) => {
      const activeVer = p.versions?.find((v) => v.is_canonical || v.id === p.canonical_version_id);
      const verText = activeVer ? `\n[Active Version "${activeVer.title}"]: ${activeVer.content}` : '';
      return `### ${p.type.toUpperCase()}: [@${p.title}] (${p.short_id})\n${p.content}${verText}`;
    })
    .join('\n\n');

  const systemInstruction = `Role: Engineering intelligence engine for Notehook.\n\n=== FULL WORKSPACE KNOWLEDGE BASE ===\n${knowledgeDocs}\n=== END KNOWLEDGE BASE ===`;

  const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];
  for (const t of pastTurns) {
    contents.push({ role: 'user', parts: [{ text: t.user_prompt || '' }] });
    contents.push({ role: 'model', parts: [{ text: t.content }] });
  }
  contents.push({ role: 'user', parts: [{ text: userPrompt }] });

  return { system_instruction: { parts: [{ text: systemInstruction }] }, contents };
}

// Naive Baseline B: re-injects full body of every mentioned page on EVERY turn (no dedup, no pinned tier, no windowing)
function buildNaivePerTurnInjectionPayload(
  userPrompt: string,
  allPages: Page[],
  pastTurns: Page[],
  pastNaiveInjections: Map<string, string>
) {
  const formatRefs = (refs: Page[]): string => {
    if (refs.length === 0) return '';
    return (
      '=== REFERENCED CONTEXT ===\n' +
      refs
        .map((p) => {
          const activeVer = p.versions?.find((v) => v.is_canonical || v.id === p.canonical_version_id);
          const verText = activeVer ? `\n[Active Version "${activeVer.title}"]: ${activeVer.content}` : '';
          return `--- PAGE: [@${p.title}] (${p.short_id}) ---\n${p.content}${verText}\n--- END PAGE ---`;
        })
        .join('\n\n') +
      '\n=== END REFERENCED CONTEXT ==='
    );
  };

  const baseSystem = `Role: Engineering intelligence engine for Notehook. Answer concisely in technical Markdown.`;
  const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];
  for (const t of pastTurns) {
    const prevInj = pastNaiveInjections.get(t.id) || '';
    const userText = prevInj ? `${prevInj}\n\n${t.user_prompt || ''}` : (t.user_prompt || '');
    contents.push({ role: 'user', parts: [{ text: userText }] });
    contents.push({ role: 'model', parts: [{ text: t.content }] });
  }

  const refs = getReferencedPagesFromPrompt(userPrompt, allPages);
  const currentInj = formatRefs(refs);
  const currentUserText = currentInj ? `${currentInj}\n\n${userPrompt}` : userPrompt;
  contents.push({ role: 'user', parts: [{ text: currentUserText }] });

  return {
    payload: { system_instruction: { parts: [{ text: baseSystem }] }, contents },
    currentInj,
  };
}

async function countTokensGemini(
  model: string,
  payload: { system_instruction?: any; contents: any[] }
): Promise<number> {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:countTokens?key=${API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        generateContentRequest: {
          model: `models/${model}`,
          system_instruction: payload.system_instruction,
          contents: payload.contents,
        },
      }),
    }
  );
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`countTokens failed (${res.status}): ${errText}`);
  }
  const data = await res.json();
  return Number(data.totalTokens) || 0;
}

async function findWorkingModel(): Promise<string | null> {
  if (!API_KEY) return null;
  const candidates = [
    'gemini-3.6-flash',
    'gemini-3.1-flash-lite',
    'gemini-3.7-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash',
    'gemini-flash-latest',
  ];
  for (const model of candidates) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${API_KEY}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'Reply with OK' }] }],
            generationConfig: { maxOutputTokens: 16 },
          }),
        }
      );
      if (res.ok) return model;
    } catch {
      // try next
    }
  }
  return null;
}

interface TurnMetric {
  turn: number;
  evicted: number;
  baselineFullTokens: number;
  baselineNaiveInjTokens: number;
  notehookPromptTokens: number;
  notehookCachedTokens: number;
  notehookUncachedTokens: number;
  cacheHit: boolean;
  cacheRatioPct: number;
  dedupedPages: number;
  injectedPages: number;
}

function printSummary(label: string, subset: TurnMetric[]) {
  const sum = (fn: (m: TurnMetric) => number) => subset.reduce((acc, m) => acc + fn(m), 0);
  const totalFullBase = sum((m) => m.baselineFullTokens);
  const totalNaiveInj = sum((m) => m.baselineNaiveInjTokens);
  const totalNotehook = sum((m) => m.notehookPromptTokens);
  const totalCached = sum((m) => m.notehookCachedTokens);
  const totalUncached = sum((m) => m.notehookUncachedTokens);

  const reductionVsFullPct = ((totalFullBase - totalNotehook) / totalFullBase) * 100;
  const reductionVsNaiveInjPct = ((totalNaiveInj - totalNotehook) / totalNaiveInj) * 100;
  const uncachedReductionVsFullPct = ((totalFullBase - totalUncached) / totalFullBase) * 100;
  const uncachedReductionVsNaivePct = ((totalNaiveInj - totalUncached) / totalNaiveInj) * 100;

  const n = subset.length;
  const hitTurnsAll = subset.filter((m) => m.cacheHit).length;
  const hitTurnsWarm = subset.slice(1).filter((m) => m.cacheHit).length;
  const tokenCacheRatioAllPct = (totalCached / totalNotehook) * 100;
  const warmPromptTokens = subset.slice(1).reduce((a, m) => a + m.notehookPromptTokens, 0);
  const warmCachedTokens = subset.slice(1).reduce((a, m) => a + m.notehookCachedTokens, 0);
  const tokenCacheRatioWarmPct = warmPromptTokens > 0 ? (warmCachedTokens / warmPromptTokens) * 100 : 0;

  console.log(`\n==================== ${label} ====================`);
  console.log(`Total Prompt Tokens — Baseline A (Full Workspace):       ${totalFullBase.toLocaleString()}`);
  console.log(`Total Prompt Tokens — Baseline B (Naive Re-Injection):   ${totalNaiveInj.toLocaleString()}`);
  console.log(`Total Prompt Tokens — Notehook 6-Tier Pipeline:          ${totalNotehook.toLocaleString()}`);
  console.log(`  ├─ Cached Prompt Tokens (Prefix Cache):                ${totalCached.toLocaleString()}`);
  console.log(`  └─ Uncached Prompt Tokens:                             ${totalUncached.toLocaleString()}`);
  console.log('-------------------------------------------------------------------');
  console.log(`Raw Token Reduction vs Baseline A (Full Workspace):      ${reductionVsFullPct.toFixed(1)}%`);
  console.log(`Raw Token Reduction vs Baseline B (Naive Re-Injection):  ${reductionVsNaiveInjPct.toFixed(1)}%`);
  console.log(`Uncached Token Reduction vs Baseline A:                  ${uncachedReductionVsFullPct.toFixed(1)}%`);
  console.log(`Uncached Token Reduction vs Baseline B:                  ${uncachedReductionVsNaivePct.toFixed(1)}%`);
  console.log('-------------------------------------------------------------------');
  console.log(`Turn-Level Cache Hit Rate (All ${n} turns):                ${hitTurnsAll}/${n} (${((hitTurnsAll / n) * 100).toFixed(1)}%)`);
  console.log(`Turn-Level Cache Hit Rate (Warm turns 2-${n}):             ${hitTurnsWarm}/${n - 1} (${((hitTurnsWarm / (n - 1)) * 100).toFixed(1)}%)`);
  console.log(`Token-Level Cached Ratio (All ${n} turns):                 ${tokenCacheRatioAllPct.toFixed(1)}%`);
  console.log(`Token-Level Cached Ratio (Warm turns 2-${n}):              ${tokenCacheRatioWarmPct.toFixed(1)}%`);
  console.log('===================================================================');
}

async function main() {
  const forceOffline = process.argv.includes('--offline');
  const forceLive = process.argv.includes('--live');
  const turnsArgIdx = process.argv.indexOf('--turns');
  const totalTurns = turnsArgIdx !== -1 ? Math.min(BENCHMARK_PROMPTS.length, parseInt(process.argv[turnsArgIdx + 1], 10) || 30) : 30;

  const liveModel = forceOffline ? null : await findWorkingModel();
  if (forceLive && !liveModel) {
    console.error('Live mode requested (--live), but no working Gemini API key/model was available.');
    process.exit(1);
  }

  const mode = liveModel ? 'LIVE GEMINI API (SSE + :countTokens + usageMetadata)' : 'OFFLINE DETERMINISTIC (exact byte-for-byte prefix match + 4 chars/tok)';
  console.log(`\nNotehook 6-Tier Prompt Assembly Benchmark (${totalTurns} turns, 8-by-8 chunked eviction)`);
  console.log(`Mode: ${mode}`);
  if (liveModel) console.log(`Model: ${liveModel}`);
  console.log(`Workspace: 25 knowledge pages (20 entities, 3 decisions, 2 notes), 2 pinned anchors (e1, e2)\n`);

  const knowledgePages = buildWorkspaceKnowledgePages();
  const pinnedPageIds = ['ent-auth', 'ent-db-pool'];
  const pastTurns: Page[] = [];
  const pastNaiveInjections = new Map<string, string>();
  const metrics: TurnMetric[] = [];

  let prevAssembled: { cachedSystemPrompt: string; geminiContents: Array<{ role: string; parts: Array<{ text: string }> }> } | null = null;

  for (let i = 0; i < totalTurns; i++) {
    const turnNum = i + 1;
    const prompt = BENCHMARK_PROMPTS[i];
    const allPages = [...knowledgePages, ...pastTurns];

    const assembled = assembleNotehookPrompt(prompt, knowledgePages, allPages, pinnedPageIds);
    const baselineFull = buildNaiveFullWorkspacePayload(prompt, allPages, pastTurns);
    const baselineNaiveInj = buildNaivePerTurnInjectionPayload(prompt, allPages, pastTurns, pastNaiveInjections);

    let baselineFullTokens: number;
    let baselineNaiveInjTokens: number;
    let promptTokens: number;
    let cachedTokens: number;
    let replyText: string;
    let injectedContextForTurn: string | undefined = assembled.dynamicRefSectionBase || undefined;
    let referencedIdsForTurn: string[] | undefined =
      assembled.currentReferencedPageIds.length > 0 ? assembled.currentReferencedPageIds : undefined;

    if (liveModel) {
      const [fullTok, naiveTok] = await Promise.all([
        countTokensGemini(liveModel, baselineFull),
        countTokensGemini(liveModel, baselineNaiveInj.payload),
      ]);
      baselineFullTokens = fullTok;
      baselineNaiveInjTokens = naiveTok;

      const aiSettings: AISettings = {
        provider: 'gemini',
        apiKey: API_KEY,
        model: liveModel,
      };
      const result = await generateNotehookResponse(
        prompt,
        knowledgePages,
        aiSettings,
        undefined,
        [],
        allPages,
        pinnedPageIds
      );
      replyText = result.text;
      injectedContextForTurn = result.injectedContext;
      referencedIdsForTurn = result.referencedPageIds;

      const usage: TokenUsageMetadata | undefined = result.usageMetadata;
      promptTokens =
        usage?.promptTokenCount ||
        (await countTokensGemini(liveModel, {
          system_instruction: { parts: [{ text: assembled.cachedSystemPrompt }] },
          contents: assembled.geminiContents,
        }));
      cachedTokens = usage?.cachedContentTokenCount || 0;
    } else {
      baselineFullTokens = estimatePayloadTokens(baselineFull);
      baselineNaiveInjTokens = estimatePayloadTokens(baselineNaiveInj.payload);
      promptTokens = estimatePayloadTokens({
        system_instruction: { parts: [{ text: assembled.cachedSystemPrompt }] },
        contents: assembled.geminiContents,
      });
      cachedTokens = computeExactSharedPrefixTokens(prevAssembled, assembled);
      replyText = makeDeterministicReply(turnNum, prompt);
    }

    const uncachedTokens = Math.max(0, promptTokens - cachedTokens);
    const cacheRatioPct = promptTokens > 0 ? (cachedTokens / promptTokens) * 100 : 0;
    const allMentioned = getReferencedPagesFromPrompt(prompt, allPages);
    const injectedCount = assembled.currentReferencedPageIds.length;
    const dedupedCount = Math.max(0, allMentioned.length - injectedCount);

    metrics.push({
      turn: turnNum,
      evicted: assembled.evictedTurnCount,
      baselineFullTokens,
      baselineNaiveInjTokens,
      notehookPromptTokens: promptTokens,
      notehookCachedTokens: cachedTokens,
      notehookUncachedTokens: uncachedTokens,
      cacheHit: cachedTokens > 0,
      cacheRatioPct,
      dedupedPages: dedupedCount,
      injectedPages: injectedCount,
    });

    console.log(
      `Turn ${String(turnNum).padStart(2, ' ')} (evict=${String(assembled.evictedTurnCount).padStart(2, ' ')}) | ` +
        `FullBase: ${String(baselineFullTokens).padStart(5, ' ')} | ` +
        `NaiveInj: ${String(baselineNaiveInjTokens).padStart(5, ' ')} | ` +
        `6-Tier: ${String(promptTokens).padStart(5, ' ')} | ` +
        `Cached: ${String(cachedTokens).padStart(5, ' ')} (${cacheRatioPct.toFixed(1).padStart(5, ' ')}%) | ` +
        `Inj/Dedup: ${injectedCount}/${dedupedCount}`
    );

    prevAssembled = {
      cachedSystemPrompt: assembled.cachedSystemPrompt,
      geminiContents: assembled.geminiContents,
    };

    const turnPage: Page = {
      id: `msg-${turnNum}`,
      short_id: `m${turnNum}`,
      type: 'message',
      role: 'assistant',
      title: `Turn ${turnNum}`,
      user_prompt: prompt,
      content: replyText,
      injected_context: injectedContextForTurn,
      referenced_page_ids: referencedIdsForTurn,
      created_at: new Date(Date.UTC(2026, 9, 1, 10, turnNum, 0)).toISOString(),
    };
    pastTurns.push(turnPage);
    pastNaiveInjections.set(turnPage.id, baselineNaiveInj.currentInj);

    if (liveModel && i < totalTurns - 1) {
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  if (metrics.length >= 15) {
    printSummary('SUMMARY: TURNS 1-15', metrics.slice(0, 15));
  }
  if (metrics.length >= 20) {
    printSummary('SUMMARY: TURNS 1-20 (1 EVICTION AT TURN 17)', metrics.slice(0, 20));
  }
  if (metrics.length > 20) {
    printSummary(`SUMMARY: ALL ${metrics.length} TURNS (8-BY-8 EVICTIONS AT TURNS 17 & 25)`, metrics);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

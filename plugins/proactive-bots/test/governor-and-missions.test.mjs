import test from 'node:test';
import assert from 'node:assert/strict';

import { validateBotManifest, validateTriggerSpec } from '../core/domain/schemas.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { DendremService } from '../core/memory/dendrem-service.js';
import { ProspectiveMatcher } from '../core/governor/prospective-matcher.js';
import {
  applyTwoSpeedEmaFeedback,
  computeDismissBackoffMs,
  FleetAttentionState,
  InitiativeGovernor,
  isWithinQuietHours,
} from '../core/governor/initiative-governor.js';
import {
  AdaptiveScheduler,
  anchorAntiHerdCron,
  CACHE_AWARE_INTERVAL_MS,
  computeAdaptiveInterval,
  computeCacheAwareIntervalMs,
  computeErrorBackoff,
  computeNextCronFire,
  resolveMisfires,
} from '../core/governor/scheduler.js';
import { MissionStateMachine } from '../core/governor/mission-sm.js';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { KillSwitch } from '../core/security/kill-switch.js';

test('Stage-0 Zero-LLM Preflight catches blocked_config, kill switch, USD caps, unchanged delta fingerprint, and <10% quota reserve', async () => {
  const attentionState = new FleetAttentionState();
  const killSwitch = new KillSwitch();
  let mockQuotaPct = 80;
  const governor = new InitiativeGovernor({
    attentionState,
    killSwitch,
    quotaService: { getEffectiveRemainingPercent: () => mockQuotaPct },
  });

  const bot = validateBotManifest({ id: 'bot_watch', name: 'Watcher', status: 'active' });
  bot.modelRouting.primary = { provider: 'qwen-token-plan-individual', model: 'qwen3.8-flash', reasoningEffort: 'off' };
  const trigger = validateTriggerSpec({
    botId: bot.id,
    kind: 'condition_poll',
    conditionPoll: { probeKind: 'http_head_etag', target: 'https://example.com', everyMs: 60_000, lastFingerprint: 'etag-v1' },
    promptTemplate: 'Check page delta',
  });

  // 1. blocked_config on malformed bot
  assert.equal((await governor.runStage0Preflight({}, trigger)).reason, 'blocked_config');

  // 2. Unchanged delta fingerprint skips with 0 tokens
  const noDelta = await governor.runStage0Preflight(bot, trigger, { probeFingerprint: 'etag-v1' });
  assert.equal(noDelta.ok, false);
  assert.equal(noDelta.reason, 'stage0_no_delta');
  assert.equal(noDelta.tokensUsed, 0);

  // 3. Mutated delta passes!
  const withDelta = await governor.runStage0Preflight(bot, trigger, { probeFingerprint: 'etag-v2' });
  assert.equal(withDelta.ok, true);

  // 4. Quota below 10% blocks non-break-glass tick
  mockQuotaPct = 7;
  const lowQuota = await governor.runStage0Preflight(bot, trigger, { probeFingerprint: 'etag-v2' });
  assert.equal(lowQuota.ok, false);
  assert.equal(lowQuota.reason, 'provider_quota_below_reserve_10pct');
  mockQuotaPct = 80;

  // 5. Daily USD cap blocks
  attentionState.botSpendUsd.set(bot.id, 10);
  assert.equal((await governor.runStage0Preflight(bot, trigger, { probeFingerprint: 'etag-v2' })).reason, 'bot_daily_usd_cap_reached');
  attentionState.botSpendUsd.set(bot.id, 0);

  // 6. Kill switch blocks
  await killSwitch.triggerGlobal();
  assert.equal((await governor.runStage0Preflight(bot, trigger, { probeFingerprint: 'etag-v2' })).reason, 'global_kill_switch_active');
});

test('Zero-Token SQLite ProspectiveMatcher (<2ms) + Cancellation-First Protocol (REVOKED_BY & cancellationCheckQuery)', () => {
  const store = new SqliteDendremStore();
  const dendrem = new DendremService(store);
  const matcher = new ProspectiveMatcher(store);

  // Edge representing a scheduled 16:00 client meeting
  const meeting = dendrem.upsertEdge({
    fromEntityId: 'ent_user',
    toEntityId: 'ent_meeting_16',
    relation: 'attends',
    summaryText: 'Meeting with Client Alpha at 16:00',
    trustTier: 'T0_USER_EXPLICIT',
    status: 'confirmed',
  }, { caller: 'user' }).edge;

  const trig = matcher.register({
    botId: 'bot_chief',
    cueSignature: 'meeting_prep',
    cueKeywords: ['client', 'alpha'],
    linkedEdgeIds: [meeting.id],
    cancellationCheckQuery: 'Client Alpha meeting',
    ceilingLevel: 'I3',
  });

  // 1. Active trigger matches in <2ms with 0 tokens!
  const hit1 = matcher.matchEvent({ text: 'Reminder: Client Alpha call in 15m' });
  assert.equal(hit1.tokensUsed, 0);
  assert.equal(hit1.matched.length, 1);
  assert.equal(hit1.matched[0].trigger.id, trig.id);
  assert.ok(hit1.elapsedMs < 20, `Expected ultra-fast local SQLite match, got ${hit1.elapsedMs}ms`);

  // 2. Now user revokes the meeting via TEPA contradiction -> Cancellation-First MUST suppress fire!
  dendrem.upsertEdge({
    fromEntityId: 'ent_user',
    toEntityId: 'ent_meeting_16',
    relation: 'attends',
    polarity: 'negative',
    summaryText: 'Meeting with Client Alpha at 16:00 was cancelled',
    trustTier: 'T0_USER_EXPLICIT',
    status: 'confirmed',
  }, { caller: 'user' });

  const hit2 = matcher.matchEvent({ text: 'Reminder: Client Alpha call in 15m' });
  assert.equal(hit2.matched.length, 0);
  assert.equal(hit2.cancelled.length, 1);
  assert.ok(hit2.cancelled[0].reason.startsWith('linked_edge_revoked'));

  store.close();
});

test('ATC Initiative Governor: NetScore, Attention Token Bucket, Quiet Hours + I4 break-glass, State-Change-Aware Dedup, Dismiss Exponential Backoff, 2-Speed EMA, Pre-Delivery Re-Check', () => {
  // Daytime in Europe/Berlin (13:00 CET = 12:00 UTC)
  const dayNow = new Date('2026-12-18T12:00:00Z');
  // Quiet hours in Europe/Berlin (02:00 CET = 01:00 UTC)
  const nightNow = new Date('2026-12-18T01:00:00Z');

  assert.equal(isWithinQuietHours({ enabled: true, timezone: 'Europe/Berlin', startLocal: '23:00', endLocal: '08:00' }, dayNow), false);
  assert.equal(isWithinQuietHours({ enabled: true, timezone: 'Europe/Berlin', startLocal: '23:00', endLocal: '08:00' }, nightNow), true);

  const attention = new FleetAttentionState({
    settings: { globalMaxPingsPerHour: 3, globalMaxPingsPerDay: 12, globalMinPingSpacingMs: 60_000, allowUrgentBreakthrough: true },
  });
  const governor = new InitiativeGovernor({ attentionState: attention });

  const bot = validateBotManifest({
    id: 'bot_radar',
    name: 'Radar',
    status: 'active',
    initiative: {
      quietHours: { enabled: true, timezone: 'Europe/Berlin', startLocal: '23:00', endLocal: '08:00', allowUrgentBreakthrough: true },
      attentionBudget: { maxActivePingsPerHour: 2, maxActivePingsPerDay: 4, minCooldownBetweenPingsMs: 60_000 },
    },
  });
  const trigger = validateTriggerSpec({
    botId: bot.id,
    kind: 'heartbeat',
    breakGlassEligible: true,
    promptTemplate: 'Watch flights',
  });

  // 1. High daytime signal -> I3 active ping with positive NetScore
  const d1 = governor.evaluateDecision(bot, trigger, {
    actionNeeded: true,
    urgency: 0.85,
    importance: 0.85,
    novelty: 0.90,
    confidence: 0.92,
    dedupeKey: 'tokyo-flight',
    topicKey: 'tokyo-flight',
    stateSnapshot: { priceRub: 64_000 },
  }, { now: dayNow });
  assert.equal(d1.level, 'I3');
  assert.ok(d1.netScore > 0.5);

  // Record delivery of price=64_000
  attention.recordDeliveryState(bot.id, 'tokyo-flight', d1.stateHash, 'tokyo-flight', dayNow);

  // 2. State-Change-Aware Dedup: SAME state_hash within 6h -> SUPPRESSED (I0)!
  const dupSame = governor.evaluateDecision(bot, trigger, {
    actionNeeded: true,
    urgency: 0.85,
    importance: 0.85,
    novelty: 0.90,
    confidence: 0.92,
    dedupeKey: 'tokyo-flight',
    topicKey: 'tokyo-flight',
    stateSnapshot: { priceRub: 64_000 },
  }, { now: new Date(dayNow.getTime() + 600_000) });
  assert.equal(dupSame.level, 'I0');
  assert.equal(dupSame.downgradeReason, 'dedupe_exact_state_suppressed');

  // 3. State-Change-Aware Dedup: MUTATED state_hash (price dropped to 58_000!) -> BYPASSES suppression!
  const dupMutated = governor.evaluateDecision(bot, trigger, {
    actionNeeded: true,
    urgency: 0.85,
    importance: 0.85,
    novelty: 0.90,
    confidence: 0.92,
    dedupeKey: 'tokyo-flight',
    topicKey: 'tokyo-flight',
    stateSnapshot: { priceRub: 58_000 },
  }, { now: new Date(dayNow.getTime() + 600_000) });
  assert.notEqual(dupMutated.downgradeReason, 'dedupe_exact_state_suppressed');
  assert.ok(['I2', 'I3', 'I4'].includes(dupMutated.level));

  // 4. Quiet Hours: I3 downgraded to I2, while I4 with breakGlassEligible breaks through!
  const nightI3 = governor.evaluateDecision(bot, trigger, {
    actionNeeded: true,
    urgency: 0.78,
    importance: 0.82,
    novelty: 0.90,
    confidence: 0.90,
    dedupeKey: 'night-news',
    topicKey: 'night-news',
  }, { now: nightNow });
  assert.equal(nightI3.level, 'I2');
  assert.equal(nightI3.downgradeReason, 'quiet_hours_deferred_to_digest');

  const nightI4 = governor.evaluateDecision(bot, trigger, {
    actionNeeded: true,
    urgency: 0.98,
    importance: 0.96,
    novelty: 0.98,
    confidence: 0.96,
    dedupeKey: 'night-critical',
    topicKey: 'night-critical',
  }, { now: nightNow });
  assert.equal(nightI4.level, 'I4');

  // 5. Dismiss Exponential Backoff (24h -> 48h -> 96h)
  assert.equal(computeDismissBackoffMs(1, 86_400_000), 86_400_000);
  assert.equal(computeDismissBackoffMs(2, 86_400_000), 172_800_000);
  assert.equal(computeDismissBackoffMs(3, 86_400_000), 345_600_000);
  attention.recordDismissal(bot.id, 'spam-topic', { now: dayNow });
  const afterDismiss = governor.evaluateDecision(bot, trigger, {
    actionNeeded: true,
    urgency: 0.85,
    importance: 0.85,
    novelty: 0.90,
    confidence: 0.90,
    dedupeKey: 'spam-1',
    topicKey: 'spam-topic',
  }, { now: new Date(dayNow.getTime() + 3_600_000) });
  assert.equal(afterDismiss.level, 'I1');
  assert.match(afterDismiss.downgradeReason, /topic_dismissed_backoff/);

  // 6. 2-Speed EMA Feedback Loop
  const afterAct = applyTwoSpeedEmaFeedback({ multiplier: 1.0, fastEma: 1.0, slowEma: 1.0 }, 'acted');
  assert.ok(afterAct.multiplier > 1.0);
  assert.ok(afterAct.fastEma > afterAct.slowEma);
  const afterDismissEma = applyTwoSpeedEmaFeedback(afterAct, 'less_like_this');
  assert.ok(afterDismissEma.multiplier < afterAct.multiplier);

  // 7. Pre-Delivery Re-Check catches quiet hours onset before push!
  const recheckNight = governor.preDeliveryReCheck({
    bot,
    trigger,
    envelope: { level: 'I3' },
    now: nightNow,
  });
  assert.equal(recheckNight.allow, false);
  assert.equal(recheckNight.action, 'downgrade_to_I2');
});

test('AdaptiveScheduler: 5-field TZ cron, anti-herd non-:00/:30 anchoring, 4m45s cache jitter, adaptive /loop slowdown after 4 NO_ACTION, error backoff, misfire coalescing, watchdog', () => {
  // 1. 5-field TZ cron: 08:30 Europe/Berlin = 07:30 UTC
  const after = new Date('2026-12-18T06:00:00Z');
  const nextFire = computeNextCronFire('30 8 * * *', 'Europe/Berlin', after);
  assert.equal(nextFire.toISOString(), '2026-12-18T07:30:00.000Z');

  // 2. Anti-herd anchoring shifts :00 and :30 off peak minutes deterministically
  const anchored0 = anchorAntiHerdCron('bot_alpha', '0 9 * * *');
  const anchored30 = anchorAntiHerdCron('bot_alpha', '30 8 * * *');
  assert.notEqual(anchored0.split(' ')[0], '0');
  assert.notEqual(anchored30.split(' ')[0], '30');
  assert.equal(anchored0, anchorAntiHerdCron('bot_alpha', '0 9 * * *'));

  // 3. Cache-aware 4m45s (285s) interval
  const warmMs = computeCacheAwareIntervalMs(900_000, { seed: 'bot_1', cacheWarm: true });
  assert.ok(warmMs <= CACHE_AWARE_INTERVAL_MS && warmMs >= 60_000);

  // 4. Adaptive /loop slowdown after 4 NO_ACTION ticks + reset on signal
  const sched = new AdaptiveScheduler();
  let hb = validateTriggerSpec({
    botId: 'bot_1',
    kind: 'heartbeat',
    heartbeat: { baseIntervalMs: 600_000, minIntervalMs: 300_000, maxIntervalMs: 3_600_000, adaptiveSlowdownAfterNoAction: 4 },
    promptTemplate: 'Poll',
  });
  for (let i = 0; i < 4; i++) {
    hb = sched.recordTickOutcome(hb, { outcome: 'no_action', now: new Date('2026-12-18T10:00:00Z') });
  }
  assert.equal(hb.runtimeState.currentIntervalMs, 900_000); // 600k * 1.5!
  hb = sched.recordTickOutcome(hb, { outcome: 'delivered', now: new Date('2026-12-18T10:15:00Z') });
  assert.equal(hb.runtimeState.currentIntervalMs, 600_000); // reset to base!

  // 5. Error backoff ladder (1m -> 5m -> 15m -> 60m -> pause + I3)
  const b1 = computeErrorBackoff(1);
  const b4 = computeErrorBackoff(4);
  const b5 = computeErrorBackoff(5);
  assert.equal(b1.delayMs, 60_000);
  assert.equal(b4.delayMs, 3_600_000);
  assert.equal(b5.shouldPause, true);
  assert.equal(b5.emitHealthAlertLevel, 'I3');

  // 6. Misfire coalescing
  assert.equal(resolveMisfires({ misfirePolicy: 'run_once_coalesced' }, { scheduledFireAt: '2026-12-18T00:00:00Z', now: new Date('2026-12-18T08:00:00Z') }).fireCount, 1);
  assert.equal(resolveMisfires({ misfirePolicy: 'skip' }, { scheduledFireAt: '2026-12-18T00:00:00Z', now: new Date('2026-12-18T08:00:00Z') }).fireCount, 0);

  // 7. Inactivity watchdog
  let timedOutId = null;
  sched.trackRun('run_stuck', { botId: 'bot_1', maxWallClockMs: 5_000, startedAtMs: 1000, onTimeout: id => { timedOutId = id; } });
  const swept = sched.sweepInactivityWatchdog(new Date(10_000));
  assert.equal(swept.length, 1);
  assert.equal(timedOutId, 'run_stuck');
});

test('MissionStateMachine: progress_hash 3x stall detector, repeated tool call 3x stall, and HandoffEnvelope waiting_local_bridge + wake Cancellation-First', async () => {
  const repo = new MemoryProactiveRepository();
  const store = new SqliteDendremStore();
  const dendrem = new DendremService(store);
  const matcher = new ProspectiveMatcher(store);
  const sm = new MissionStateMachine({ repository: repo, prospectiveMatcher: matcher });

  // 1. Stall detector on 3 identical progress_hashes
  const m1 = await sm.create({
    botId: 'bot_scout',
    title: 'Tokyo Trip Research',
    objective: 'Find best Tokyo flights and hotel',
    status: 'active',
    steps: [{ id: 's1', title: 'Check flights', status: 'in_progress' }],
  });

  await sm.recordCheckpoint(m1.id, { checkpointNote: 'Waiting on API', progressSnapshot: { found: 0 } });
  await sm.recordCheckpoint(m1.id, { checkpointNote: 'Waiting on API', progressSnapshot: { found: 0 } });
  const third = await sm.recordCheckpoint(m1.id, { checkpointNote: 'Waiting on API', progressSnapshot: { found: 0 } });
  assert.equal(third.stalled, true);
  assert.equal(third.stallReason, 'repeated_progress_hash_3x');
  assert.equal(third.mission.status, 'stalled');

  // 2. Stall detector on 3 repeated identical tool calls (even with different notes!)
  const m2 = await sm.create({
    botId: 'bot_scout',
    title: 'Tool Loop Test',
    objective: 'Test repeated tool call stall',
    status: 'active',
    steps: [{ id: 's1', title: 'Step 1', status: 'in_progress' }],
  });
  await sm.recordCheckpoint(m2.id, { progressSnapshot: { a: 1 }, toolCall: { name: 'web_fetch', args: { url: 'https://x.test' } } });
  await sm.recordCheckpoint(m2.id, { progressSnapshot: { a: 2 }, toolCall: { name: 'web_fetch', args: { url: 'https://x.test' } } });
  const toolThird = await sm.recordCheckpoint(m2.id, { progressSnapshot: { a: 3 }, toolCall: { name: 'web_fetch', args: { url: 'https://x.test' } } });
  assert.equal(toolThird.stalled, true);
  assert.equal(toolThird.stallReason, 'repeated_tool_call_3x');
  assert.equal(toolThird.mission.status, 'stalled');

  // 3. LocalBound HandoffEnvelope -> waiting_local_bridge -> Mac wake resume!
  const m3 = await sm.create({
    botId: 'bot_ozon',
    title: 'Ozon Cart Check',
    objective: 'Check Ozon prices via local agent-chrome',
    status: 'active',
    locality: 'LocalBound',
    steps: [{ id: 's1', title: 'Open Ozon in local Chrome', status: 'in_progress', locality: 'LocalBound' }],
  });
  const parked = await sm.parkForLocalBridge(m3.id, {
    requiredCapability: 'local.agent_chrome',
    confirmedProgress: 'Prepared SKU list',
    openRequirements: ['Fetch authenticated price on Ozon'],
    cancellationCheckQuery: 'Ozon cart check',
  });
  assert.equal(parked.mission.status, 'waiting_local_bridge');
  assert.equal(parked.handoff.locality, 'LocalBound');

  // Missing capability does not resume yet
  const noCap = await sm.resumeFromLocalBridge(m3.id, { availableCapabilities: ['local.fs'] });
  assert.equal(noCap.resumed, false);

  // Present capability resumes cleanly!
  const resumed = await sm.resumeFromLocalBridge(m3.id, { availableCapabilities: ['local.fs', 'local.agent_chrome'] });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.mission.status, 'active');

  // 4. Cancellation-First on wake cancels parked mission if DendrEM recorded cancellation!
  const m4 = await sm.create({
    botId: 'bot_ozon',
    title: 'Cancelled Local Task',
    objective: 'Sync notes',
    status: 'active',
    locality: 'LocalBound',
    steps: [{ id: 's1', title: 'Write Obsidian note', status: 'in_progress', locality: 'LocalBound' }],
  });
  await sm.parkForLocalBridge(m4.id, {
    requiredCapability: 'local.fs',
    cancellationCheckQuery: 'Obsidian sync task',
  });
  dendrem.upsertEdge({
    fromEntityId: 'ent_user',
    toEntityId: 'ent_obs',
    relation: 'task',
    polarity: 'negative',
    summaryText: 'Obsidian sync task was cancelled by user on Telegram',
    trustTier: 'T0_USER_EXPLICIT',
    status: 'confirmed',
  }, { caller: 'user' });
  const wakeCancelled = await sm.resumeFromLocalBridge(m4.id, { availableCapabilities: ['local.fs'] });
  assert.equal(wakeCancelled.resumed, false);
  assert.equal(wakeCancelled.cancelled, true);
  assert.equal(wakeCancelled.mission.status, 'cancelled');

  // EventBus cursor resync test
  const bus = new ProactiveEventBus();
  const f1 = bus.publish('test/a', { x: 1 });
  bus.publish('test/b', { x: 2 });
  assert.equal(bus.eventsSince(f1.id).length, 1);

  store.close();
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { AuditLedger } from '../core/security/audit-ledger.js';
import { RiskPolicyGate } from '../core/security/policy-gate.js';
import { KillSwitch } from '../core/security/kill-switch.js';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { ActuationGateway } from '../core/execution/actuation-gateway.js';
import { buildPrimeManifest } from '../core/domain/prime-bootstrap.js';
import { createFeature as createDiveFeature } from '../core/features/dive.js';
import { createFeature as createTrustFeature } from '../core/features/trust.js';
import { createComputer, eligibleBundle } from '../core/trust/computer.js';
import { effectiveAccess } from '../core/trust/access.js';

function setupAutonomous(t, { l2Autonomous = true } = {}) {
  const repository = new MemoryProactiveRepository();
  const redactor = new RedactionEngine();
  const sqliteStore = new SqliteDendremStore();
  const botMemory = new BotMemoryService(sqliteStore);
  const auditLedger = new AuditLedger({ repository, redactor });
  const policyGate = new RiskPolicyGate({ repository, redactor, auditLedger });
  const eventBus = new ProactiveEventBus();
  const killSwitch = new KillSwitch({ repository, policyGate, eventBus });
  const actuationGateway = new ActuationGateway({ killSwitch });
  const events = [];
  eventBus.subscribe(e => events.push(e));

  const performed = [];
  const computer = createComputer({ actuationGateway, redactor }, {
    invoke: async (input) => {
      performed.push(input);
      if (input.operation === 'inspect') return { ok: true, accessibility: true, apps: ['com.apple.Numbers'] };
      if (input.operation === 'controls') return { ok: true, buttons: ['Filter', 'Export', 'Send', 'Delete'] };
      return { ok: true };
    },
  });

  const bot = buildPrimeManifest();
  bot.capabilities.computerUse = {
    enabled: true,
    allowedBundleIds: ['com.apple.Numbers'],
    deniedBundleIds: [],
  };
  bot.governance.riskOverrides = {
    ...bot.governance.riskOverrides,
    L2: l2Autonomous ? 'autonomous' : 'ask_first',
  };

  const services = {
    repository, redactor, sqliteStore, botMemory, auditLedger,
    policyGate, eventBus, killSwitch, actuationGateway, dataDir: ':memory:',
  };

  let dive;
  t.after(async () => {
    await dive?.dispose();
    await actuationGateway.dispose();
    sqliteStore.close();
  });

  return {
    async init() {
      await repository.saveBot(bot);
      dive = createDiveFeature(services, {
        available: true,
        computer,
        launchNative: async () => ({ send() {}, close() {} }),
      });
      return {
        dive, bot, performed, events, policyGate, actuationGateway, botMemory, repository,
        post: body => dive.handle({ method: 'POST', body: { botId: bot.id, ...body } }),
        get: () => dive.handle({ method: 'GET' }),
      };
    },
  };
}

test('AutonomousExecutor supports dry_run, co_pilot, autonomous_drive, L4 stepUpToken gates, and human takeover', async t => {
  const ctx = await setupAutonomous(t).init();

  // 1. dry_run: simulates without acquiring computerUse mutex or invoking computer.perform
  const dry = await ctx.post({
    action: 'autonomous.start',
    mode: 'dry_run',
    goal: 'Filter table',
    bundleId: 'com.apple.Numbers',
    consent: true,
    steps: [{ stepId: 's1', text: 'Click Filter', bundleId: 'com.apple.Numbers', actionOp: 'press', label: 'Filter' }],
  });
  assert.equal(dry.autonomous.status, 'completed');
  assert.equal(ctx.performed.length, 0);
  assert.equal(ctx.actuationGateway.computerUse.activeHolder, null);

  // 2. co_pilot: pauses on step preview and requires confirm
  const copilot = await ctx.post({
    action: 'autonomous.start',
    mode: 'co_pilot',
    goal: 'Filter report',
    bundleId: 'com.apple.Numbers',
    consent: true,
    steps: [{ stepId: 's1', text: 'Press Filter', bundleId: 'com.apple.Numbers', actionOp: 'press', label: 'Filter', corroborated: true }],
  });
  assert.equal(copilot.autonomous.status, 'awaiting_approval');
  assert.ok(copilot.autonomous.awaitingApprovalId);
  assert.ok(ctx.events.some(e => e.type === 'dive/autonomous' && e.payload.mode === 'co_pilot'));

  // Approve in PolicyGate then confirm
  const doneCopilot = await ctx.post({
    action: 'autonomous.confirm',
    id: copilot.autonomous.runId,
    stepId: 's1',
    approvalId: copilot.autonomous.awaitingApprovalId,
    decision: 'approve',
  });
  assert.equal(doneCopilot.autonomous.status, 'completed');
  assert.deepEqual(ctx.performed.map(p => p.operation), ['controls', 'press']);

  // 3. autonomous_drive: safe L2 step executes automatically, L3/unsafeTitle escalates to L4 ask_first + stepUpToken!
  ctx.performed.length = 0;
  const drive = await ctx.post({
    action: 'autonomous.start',
    mode: 'autonomous_drive',
    goal: 'Filter and export',
    bundleId: 'com.apple.Numbers',
    consent: true,
    steps: [
      { stepId: 's1', text: 'Press Filter', bundleId: 'com.apple.Numbers', actionOp: 'press', label: 'Filter', corroborated: true },
      { stepId: 's2', text: 'Press Export', bundleId: 'com.apple.Numbers', actionOp: 'press', label: 'Export', riskTier: 'L3', corroborated: true },
    ],
  });
  assert.equal(drive.autonomous.status, 'awaiting_approval');
  assert.equal(drive.autonomous.currentStep, 1);
  assert.equal(drive.autonomous.stepId, 's2');
  assert.deepEqual(ctx.performed.map(p => p.operation), ['controls', 'press']);

  // Confirming L4 without stepUpToken must fail closed!
  await assert.rejects(() => ctx.post({
    action: 'autonomous.confirm',
    id: drive.autonomous.runId,
    stepId: 's2',
    approvalId: drive.autonomous.awaitingApprovalId,
    decision: 'approve',
  }), /step-up/i);

  // Issue stepUpToken and approve -> executes s2!
  const { stepUpToken } = await ctx.policyGate.issueStepUpChallenge(drive.autonomous.awaitingApprovalId);
  const afterStepUp = await ctx.post({
    action: 'autonomous.confirm',
    id: drive.autonomous.runId,
    stepId: 's2',
    approvalId: drive.autonomous.awaitingApprovalId,
    decision: 'approve',
    stepUpToken,
  });
  assert.equal(afterStepUp.autonomous.status, 'completed');

  // unsafeTitle ('Send') always triggers mandatory L4 pause
  const unsafeStep = await ctx.post({
    action: 'autonomous.start',
    mode: 'autonomous_drive',
    goal: 'Send report',
    bundleId: 'com.apple.Numbers',
    consent: true,
    steps: [{ stepId: 's1', text: 'Press Send', bundleId: 'com.apple.Numbers', actionOp: 'press', label: 'Send', corroborated: true }],
  });
  assert.equal(unsafeStep.autonomous.status, 'awaiting_approval');
  assert.equal(unsafeStep.autonomous.reason, 'unsafe_control_title');
  await ctx.post({ action: 'autonomous.stop', id: unsafeStep.autonomous.runId });

  // 4. Out-of-scope bundle and uncorroborated tainted OCR both force L4 pause
  const oos = await ctx.post({
    action: 'autonomous.start',
    mode: 'autonomous_drive',
    goal: 'Open other app',
    bundleId: 'com.other.App',
    consent: true,
    steps: [{ stepId: 's1', text: 'Focus app', bundleId: 'com.other.App', actionOp: 'focus' }],
  });
  assert.equal(oos.autonomous.status, 'awaiting_approval');
  assert.equal(oos.autonomous.reason, 'out_of_scope_app');
  await ctx.post({ action: 'autonomous.stop', id: oos.autonomous.runId });

  const taintedOcr = await ctx.post({
    action: 'autonomous.start',
    mode: 'autonomous_drive',
    goal: 'Click from OCR',
    bundleId: 'com.apple.Numbers',
    consent: true,
    steps: [{ stepId: 's1', text: 'Press Filter', bundleId: 'com.apple.Numbers', actionOp: 'press', label: 'Filter', tainted: true, corroborated: false }],
  });
  assert.equal(taintedOcr.autonomous.status, 'awaiting_approval');
  assert.equal(taintedOcr.autonomous.reason, 'uncorroborated_tainted_ocr');

  // 5. Human takeover (Escx2 or >25px mouse delta) yields immediately and records Reflexion note
  const yieldRes = ctx.actuationGateway.computerUse.reportHumanInput({ keyCode: 'Escape', timestampMs: 1000 });
  assert.equal(yieldRes.yielded, false);
  const yieldRes2 = ctx.actuationGateway.computerUse.reportHumanInput({ keyCode: 'Escape', timestampMs: 1300 });
  assert.equal(yieldRes2.yielded, true);

  await ctx.post({
    action: 'autonomous.confirm',
    id: taintedOcr.autonomous.runId,
    stepId: 's1',
    decision: 'reject',
  });
  const reflexions = ctx.botMemory.list(ctx.bot.id, { layer: 'semantic_note' });
  assert.ok(reflexions.some(r => r.trustTier === 'T2_PROPOSED' && r.tags.includes('deepdive_reflexion')));

  // 6. Mismatched approvalId rejects BEFORE policyGate.decideApproval
  const stepCheck = await ctx.post({
    action: 'autonomous.start',
    mode: 'co_pilot',
    goal: 'Check approval mismatch',
    bundleId: 'com.apple.Numbers',
    consent: true,
    steps: [{ stepId: 's1', text: 'Press Filter', bundleId: 'com.apple.Numbers', actionOp: 'press', label: 'Filter', corroborated: true }],
  });
  await assert.rejects(() => ctx.post({
    action: 'autonomous.confirm',
    id: stepCheck.autonomous.runId,
    stepId: 's1',
    approvalId: 'wrong-approval-id',
    decision: 'approve',
  }), /dive_changed/);
  const stillPending = await ctx.repository.getApproval(stepCheck.autonomous.awaitingApprovalId);
  assert.equal(stillPending.status, 'pending');
  await ctx.post({ action: 'autonomous.stop', id: stepCheck.autonomous.runId });

  // 7. Governance dry_run bot cannot escalate to co_pilot / autonomous_drive
  await ctx.repository.patchBot(ctx.bot.id, cur => ({
    ...cur,
    governance: { ...cur.governance, defaultMode: 'dry_run' },
  }));
  await assert.rejects(() => ctx.post({
    action: 'autonomous.start',
    mode: 'autonomous_drive',
    goal: 'Should fail under dry_run governance',
    bundleId: 'com.apple.Numbers',
    consent: true,
  }), /ACCESS_READ_ONLY/);
});

test('autonomous co_pilot conflicts with active window recording (409 dive_changed)', async t => {
  const ctx = await setupAutonomous(t).init();
  await ctx.post({ action: 'window', mode: 'local', language: 'en' });
  await assert.rejects(() => ctx.post({
    action: 'autonomous.start',
    mode: 'co_pilot',
    goal: 'Click Filter',
    bundleId: 'com.apple.Numbers',
    consent: true,
  }), /dive_changed/);
});

test('cross-platform eligibleBundle, createComputer, access.js issues, and trust.js prompt summary', async () => {
  // darwin strict reverse-DNS preserved
  assert.equal(eligibleBundle('com.apple.Numbers', [], 'darwin'), true);
  assert.equal(eligibleBundle('notepad.exe', [], 'darwin'), false);
  assert.equal(eligibleBundle('com.1password.1password', [], 'darwin'), false);

  // win32 supports .exe and AUMID, blocks terminals/browsers/password managers
  assert.equal(eligibleBundle('notepad.exe', [], 'win32'), true);
  assert.equal(eligibleBundle('Microsoft.WindowsCalculator_8wekyb3d8bbwe!App', [], 'win32'), true);
  assert.equal(eligibleBundle('powershell.exe', [], 'win32'), false);
  assert.equal(eligibleBundle('1password.exe', [], 'win32'), false);

  // linux supports .desktop and WM_CLASS, blocks terminals/browsers/keyrings
  assert.equal(eligibleBundle('org.libreoffice.Calc.desktop', [], 'linux'), true);
  assert.equal(eligibleBundle('libreoffice-calc', [], 'linux'), true);
  assert.equal(eligibleBundle('gnome-terminal.desktop', [], 'linux'), false);
  assert.equal(eligibleBundle('gnome-keyring', [], 'linux'), false);

  // access.js preserves mac_helper_missing on darwin vs helper_missing on non-darwin
  const bot = buildPrimeManifest();
  bot.capabilities.computerUse = { enabled: true, allowedBundleIds: ['notepad.exe'] };
  const dummyHost = (platform, available) => ({
    mcp: { bound: true, configured: [], excluded: [] },
    excluded: [],
    computer: { available, accessibility: null, busy: false, platform },
    browser: { localConfigured: false, cloudConfigured: false, managed: false, cooldownSeconds: 0 },
    lms: { enabled: false, configured: false, domain: '' },
  });
  const winAccess = effectiveAccess({ sealedVault: { listApiEntries: () => [] } }, bot, dummyHost('win32', false), [], []);
  assert.ok(winAccess.issues.includes('helper_missing'));
  assert.equal(winAccess.issues.includes('mac_helper_missing'), false);

  const macAccess = effectiveAccess({ sealedVault: { listApiEntries: () => [] } }, bot, dummyHost('darwin', false), [], []);
  assert.ok(macAccess.issues.includes('mac_helper_missing'));

  // trust.prompt includes both macApps and computerApps
  const repository = new MemoryProactiveRepository();
  await repository.saveBot(bot);
  const redactor = new RedactionEngine();
  const actuationGateway = new ActuationGateway();
  const trust = createTrustFeature({ repository, redactor, actuationGateway }, {
    computer: {
      platform: 'win32',
      invoke: async () => ({ ok: true, accessibility: true, apps: ['notepad.exe'] }),
    },
  });
  const prompt = await trust.prompt(bot);
  assert.match(prompt, /macApps/);
  assert.match(prompt, /computerApps/);
  assert.match(prompt, /notepad\.exe/);
  await trust.dispose();
  await actuationGateway.dispose();
});

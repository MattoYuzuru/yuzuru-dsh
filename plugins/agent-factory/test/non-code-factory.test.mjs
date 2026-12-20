import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateAndNormalizeGraph } from '../core/domain/graph-validator.js';
import { DEFAULT_SETTINGS } from '../core/domain/schemas.js';
import { ModelCatalogService } from '../core/catalog/model-catalog.js';
import { NodeExecutor } from '../core/execution/node-executor.js';
import { OrchestratorAgent } from '../core/execution/orchestrator-agent.js';
import { GraphRunController } from '../core/execution/graph-runtime.js';

test('Domain-Agnostic Non-Code Factory: conflicting documents -> deterministic JSON schema + citation gate -> blind fact-checker catches fabrication', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-noncode-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Create raw non-code source documents with deliberate contradictions
  await writeFile(join(dir, 'product-spec.md'), '# Product Spec\nMax payload: 5 MB\nSLA uptime: 99.9%\n');
  await writeFile(join(dir, 'infra-runbook.md'), '# Infra Runbook\nNGINX client_max_body_size: 1 MB\nSLA uptime: 99.5%\n');

  let synthRound = 0;
  let criticRound = 0;

  const executor = new NodeExecutor(null, {
    customInvoke: async ({ role, cwd, prompt }) => {
      const digest = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(prompt)?.[1] ?? 'none';

      if (role === 'scout') {
        return {
          ok: true,
          structured: {
            status: 'complete',
            summary: 'Inventoried 2 spec documents',
            deliverable: 'product-spec.md and infra-runbook.md define payload limits and SLA targets.',
            artifacts: ['product-spec.md', 'infra-runbook.md'],
            blockerReason: '',
          },
        };
      }

      if (role === 'synthesizer') {
        synthRound++;
        if (synthRound === 1) {
          // Round 1: valid JSON schema, BUT bogus line citation `product-spec.md:99` + omits SLA contradiction!
          await writeFile(join(cwd, 'audit.json'), JSON.stringify({
            contradictions: [{ topic: 'payload', sources: ['product-spec.md:99', 'infra-runbook.md:2'] }],
          }, null, 2));
          await writeFile(join(cwd, 'report.md'), 'Payload mismatch at product-spec.md:99 vs infra-runbook.md:2.\n');
        } else {
          // Round 2 sees deterministic citation-check failure log AND critic finding -> fixes both!
          assert.match(prompt, /out of range/);
          assert.match(prompt, /SLA uptime/);
          await writeFile(join(cwd, 'audit.json'), JSON.stringify({
            contradictions: [
              { topic: 'payload', sources: ['product-spec.md:2', 'infra-runbook.md:2'] },
              { topic: 'sla', sources: ['product-spec.md:3', 'infra-runbook.md:3'] },
            ],
          }, null, 2));
          await writeFile(
            join(cwd, 'report.md'),
            '1. Payload mismatch: product-spec.md:2 (5 MB) vs infra-runbook.md:2 (1 MB).\n2. SLA mismatch: product-spec.md:3 (99.9%) vs infra-runbook.md:3 (99.5%).\n',
          );
        }
        return {
          ok: true,
          structured: { status: 'complete', summary: `Audit synthesis round ${synthRound}`, keyOutputs: ['audit.json', 'report.md'], blockerReason: '' },
          usage: { uncachedInputTokens: 600, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
          costUsd: 0.008,
        };
      }

      if (role === 'critic') {
        criticRound++;
        if (criticRound === 1) {
          return {
            ok: true,
            structured: {
              digest,
              verdict: 'changes-requested',
              summary: 'Citation failed deterministic check and SLA contradiction missed',
              findings: [
                { severity: 'blocking', path: 'report.md', line: 1, evidence: 'Missed SLA uptime contradiction (99.9% vs 99.5%)', suggestion: 'Add SLA contradiction with valid line citations' },
              ],
            },
            usage: { uncachedInputTokens: 500, outputTokens: 120, cacheReadTokens: 0, cacheWriteTokens: 0 },
            costUsd: 0.006,
          };
        }
        return {
          ok: true,
          structured: { digest, verdict: 'pass', summary: 'All contradictions verified with valid citations', findings: [] },
          usage: { uncachedInputTokens: 500, outputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0 },
          costUsd: 0.005,
        };
      }

      throw new Error(`Unexpected role ${role}`);
    },
  });

  const graph = validateAndNormalizeGraph({
    title: 'Document Contradiction Audit',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      { id: 'scout', title: 'Doc Scout', role: 'scout', objective: 'Inventory docs', dependsOn: ['orchestrator'] },
      {
        id: 'synth',
        title: 'Contradiction Auditor',
        role: 'synthesizer',
        objective: 'Find all contradictions with verifiable citations',
        isolation: 'artifact-subdir',
        dependsOn: ['scout'],
        ralph: {
          enabled: true,
          maxRounds: 3,
          criticRoleLabel: 'Blind Fact-Checker',
          checks: [
            { kind: 'required-files', name: 'Deliverables exist', files: ['audit.json', 'report.md'] },
            {
              kind: 'json-schema',
              name: 'Audit schema',
              target: 'audit.json',
              schema: {
                type: 'object',
                required: ['contradictions'],
                properties: { contradictions: { type: 'array', minItems: 1 } },
              },
            },
            { kind: 'citation-check', name: 'Verifiable source citations', target: 'report.md', minMatches: 2 },
          ],
        },
      },
    ],
  });

  const run = {
    id: 'run-noncode-1',
    sessionId: 'sess-nc',
    objective: 'Audit conflicting docs',
    criteria: ['Zero invalid citations', 'All contradictions captured'],
    status: 'planning',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const catalogService = new ModelCatalogService(null);
  const controller = new GraphRunController({
    run,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor }),
    executor,
    settings: DEFAULT_SETTINGS,
  });

  const finalRun = await controller.execute();
  assert.equal(finalRun.status, 'completed');
  assert.equal(synthRound, 2);
  assert.equal(criticRound, 2);
  assert.equal(finalRun.scorecard.defectsCaughtByCritic, 1);

  const finalJson = JSON.parse(await readFile(join(finalRun.artifactsDir, 'synth', 'audit.json'), 'utf8'));
  assert.equal(finalJson.contradictions.length, 2);
});

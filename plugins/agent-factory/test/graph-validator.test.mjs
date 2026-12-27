import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findReadyNodes, isGraphTerminal, validateAndNormalizeGraph } from '../core/domain/graph-validator.js';
import {
  BUILTIN_BLUEPRINTS,
  extractBlueprintFromRun,
  instantiateBlueprint,
  selectBestFallbackBlueprint,
} from '../core/domain/blueprints.js';
import {
  classifyArtifactFile,
  listRunArtifacts,
  readRunArtifact,
  resolveRunRootDir,
} from '../core/workspace/artifact-browser.js';
import { ValidationError } from '../core/domain/errors.js';
import { ModelCatalogService, matchSupportedEffort, resolveDynamicMaxTokens } from '../core/catalog/model-catalog.js';

test('validateAndNormalizeGraph builds topological layers, auto-wires Integrator for worktrees, and adds ralph loops', () => {
  const graph = validateAndNormalizeGraph({
    title: 'Parallel Service Build',
    workspaceKind: 'git',
    nodes: [
      { id: 'scout', role: 'scout', objective: 'Map repo' },
      {
        id: 'b-auth',
        role: 'builder',
        objective: 'Build auth',
        isolation: 'git-worktree',
        dependsOn: ['scout'],
        ralph: { enabled: true, maxRounds: 4 },
      },
      {
        id: 'b-queue',
        role: 'builder',
        objective: 'Build queue',
        isolation: 'git-worktree',
        dependsOn: ['scout'],
        ralph: { enabled: true, maxRounds: 3 },
      },
    ],
  });

  // Auto-wired dedicated Integrator node
  const integrator = graph.nodes.find(n => n.role === 'integrator');
  assert.ok(integrator, 'Expected dedicated Integrator node to be auto-wired');
  assert.deepEqual([...integrator.dependsOn].sort(), ['b-auth', 'b-queue']);

  // Layers: [scout] -> [b-auth, b-queue] -> [integrator]
  assert.equal(graph.layers.length, 3);
  assert.deepEqual(graph.layers[0], ['scout']);
  assert.deepEqual([...graph.layers[1]].sort(), ['b-auth', 'b-queue']);
  assert.deepEqual(graph.layers[2], [integrator.id]);

  // Merge edges & Ralph loopback edges synthesized
  const mergeEdges = graph.edges.filter(e => e.kind === 'merge');
  assert.equal(mergeEdges.length, 2);
  const loopEdges = graph.edges.filter(e => e.kind === 'ralph-loop');
  assert.equal(loopEdges.length, 3); // b-auth, b-queue, integrator

  // Ready nodes progression
  assert.deepEqual(findReadyNodes(graph).map(n => n.id), ['scout']);
  graph.nodes.find(n => n.id === 'scout').status = 'completed';
  assert.deepEqual(findReadyNodes(graph).map(n => n.id).sort(), ['b-auth', 'b-queue']);
  assert.equal(isGraphTerminal(graph), false);
});

test('validateAndNormalizeGraph rejects macro DAG cycles cleanly', () => {
  assert.throws(() => validateAndNormalizeGraph({
    nodes: [
      { id: 'a', role: 'scout', dependsOn: ['b'] },
      { id: 'b', role: 'architect', dependsOn: ['a'] },
    ],
  }), /Dependency cycle detected/);
});

test('blueprints instantiate cleanly for both code and non-code tasks and extract back from runs', () => {
  const bp = BUILTIN_BLUEPRINTS.find(b => b.id === 'builtin:fullstack-service');
  const graph = instantiateBlueprint(bp, {
    objective: 'Build webhook service',
    criteria: ['Idempotency holds under concurrency'],
    workspaceKind: 'git',
    useWorktrees: true,
    defaultChecks: [{ kind: 'shell', name: 'npm test', command: 'npm test' }],
  });
  assert.ok(graph.nodes.some(n => n.role === 'integrator'));
  assert.ok(graph.nodes.find(n => n.id === 'builder-core').ralph.checks.length === 1);

  const saved = extractBlueprintFromRun({ graph }, { name: 'My Webhook Blueprint' });
  assert.equal(saved.builtIn, false);
  assert.equal(saved.name, 'My Webhook Blueprint');
  assert.equal(saved.graphTemplate.nodes.length, graph.nodes.length);
});

test('ModelCatalogService discovers heterogeneous native + agent-hub providers and assigns cross-model critic', async () => {
  const mockCtx = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'zai-54', model: 'glm-5.4' }) },
    localAgentHub: {
      listProviders: () => [
        { id: 'codex', displayName: 'OpenAI Codex', kind: 'codex', enabled: true, ready: true, modelCount: 1, supportsSubagent: true },
        { id: 'antigravity', displayName: 'Antigravity', kind: 'acp', enabled: true, ready: true, modelCount: 1, supportsSubagent: true, subagentProviderName: 'hub-antigravity', defaultModel: 'gemini-4' },
      ],
      getCatalog: () => ({
        updatedAt: Date.now(),
        providers: {
          codex: { models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }] },
          antigravity: { models: [{ id: 'gemini-4', name: 'Gemini 4' }] },
        },
      }),
      onChange: () => () => {},
    },
    subagents: {
      getProvider: name => (name === 'hub-antigravity' ? { name } : null),
    },
    llm: {
      listProviders: () => [
        { id: 'zai-54', name: 'Z.AI GLM' },
        { id: 'deepseek-official', name: 'DeepSeek API' },
        { id: 'codex', name: 'OpenAI Codex' },
      ],
      listModels: async (id) => {
        if (id === 'zai-54') return [{ id: 'glm-5.4', name: 'GLM-5.4', maxTokens: 131_072 }];
        if (id === 'deepseek-official') return [{ id: 'deepseek-reasoner', name: 'DeepSeek R1', maxTokens: 65_536 }];
        if (id === 'codex') return [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', maxTokens: 65_536 }];
        return [];
      },
      resolveModelInfo: async (prov, model) => {
        if (prov === 'codex') return { maxTokens: 65_536, reasoning: { defaultEffort: 'low', efforts: [{ id: 'low' }, { id: 'high' }, { id: 'xhigh' }, { id: 'ultra' }] } };
        if (prov === 'zai-54') return { maxTokens: 131_072, reasoning: { defaultEffort: 'low', efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }, { id: 'max' }] } };
        return { maxTokens: 65_536, reasoning: { defaultEffort: 'high', efforts: [{ id: 'high' }] } };
      },
    },
  };

  const service = new ModelCatalogService(mockCtx);
  const catalog = await service.listCatalog();
  assert.equal(catalog.providers.length, 4); // zai-54, deepseek-official, codex, hub-antigravity
  assert.equal(catalog.providers.find(p => p.id === 'codex').transportKind, 'external-cli');
  assert.equal(catalog.providers.find(p => p.id === 'hub-antigravity').transportKind, 'external-subagent');

  // Builder pinned to Codex xhigh via user override
  const builderRoute = service.resolveRouteForRole({
    role: 'builder',
    catalog,
    sessionOverrides: { builder: { provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'xhigh' } },
    qualityPreset: 'max',
  });
  assert.equal(builderRoute.provider, 'codex');
  assert.equal(builderRoute.model, 'gpt-6.2-sol');
  assert.equal(builderRoute.reasoningEffort, 'xhigh');
  assert.equal(builderRoute.transport, 'external-cli');

  // Critic automatically chooses a DIFFERENT native-spawn model than builder for cross-model blind review!
  const criticRoute = service.resolveRouteForRole({
    role: 'critic',
    catalog,
    qualityPreset: 'max',
    excludeRoute: builderRoute,
  });
  assert.notEqual(criticRoute.provider, 'codex');
  assert.equal(criticRoute.transport, 'native-spawn');

  // Effort matching & V5.0 dynamic maxTokens scaling (prevents 32K truncation on high/xhigh)
  assert.equal(matchSupportedEffort('xhigh', [{ id: 'low' }, { id: 'high' }, { id: 'max' }]), 'max');
  assert.equal(resolveDynamicMaxTokens('medium', 'auto', { maxTokens: 65_536 }), 32_768);
  assert.equal(resolveDynamicMaxTokens('xhigh', 'auto', { maxTokens: 65_536 }), 65_536);
  assert.equal(resolveDynamicMaxTokens('ultra', 'auto', { maxTokens: 32_000 }), 32_000);
});

test('validateAndNormalizeGraph V3: supports 64 nodes (rejects 65), inherits up to 16 checks, preserves shortTitle, and minimizes crossings via barycenter sweeps', () => {
  // 1. 64-node graph passes; 65-node graph rejected
  const nodes64 = Array.from({ length: 64 }, (_, i) => ({
    id: `n-${i}`,
    role: i === 0 ? 'orchestrator' : 'researcher',
    dependsOn: i === 0 ? [] : ['n-0'],
  }));
  const g64 = validateAndNormalizeGraph({
    title: 'Large 64-Node Hierarchy',
    shortTitle: '  64-Node Hierarchy  ',
    workspaceKind: 'artifact',
    nodes: nodes64,
  });
  assert.equal(g64.nodes.length, 64);
  assert.equal(g64.shortTitle, '64-Node Hierarchy');

  const nodes65 = [...nodes64, { id: 'n-64', role: 'synthesizer', dependsOn: ['n-0'] }];
  assert.throws(() => validateAndNormalizeGraph({ nodes: nodes65 }), /maximum node count \(64\)/);

  // 2. autoWireIntegrator inherits up to 16 checks (not truncated to 8)
  const manyChecks = Array.from({ length: 10 }, (_, i) => ({
    kind: 'shell',
    name: `Check A${i}`,
    command: `echo a${i}`,
  }));
  const moreChecks = Array.from({ length: 10 }, (_, i) => ({
    kind: 'shell',
    name: `Check B${i}`,
    command: `echo b${i}`,
  }));
  const gChecks = validateAndNormalizeGraph({
    workspaceKind: 'git',
    nodes: [
      { id: 'b1', role: 'builder', isolation: 'git-worktree', ralph: { enabled: true, checks: manyChecks } },
      { id: 'b2', role: 'builder', isolation: 'git-worktree', ralph: { enabled: true, checks: moreChecks } },
    ],
  });
  const autoInt = gChecks.nodes.find(n => n.role === 'integrator');
  assert.equal(autoInt.ralph.checks.length, 16);

  // 3. Barycenter crossing minimization untangles multi-tier scrambled layers cleanly
  const crossed = validateAndNormalizeGraph({
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orch', role: 'orchestrator', group: 'meta' },
      { id: 'lead-a', role: 'lead', group: 'alpha', dependsOn: ['orch'] },
      { id: 'lead-b', role: 'lead', group: 'beta', dependsOn: ['orch'] },
      // Intentionally interleaved/reversed children under lead-b and lead-a
      { id: 'w-b1', role: 'builder', group: 'beta', dependsOn: ['lead-b'] },
      { id: 'w-a1', role: 'builder', group: 'alpha', dependsOn: ['lead-a'] },
      { id: 'w-b2', role: 'builder', group: 'beta', dependsOn: ['lead-b'] },
      { id: 'w-a2', role: 'builder', group: 'alpha', dependsOn: ['lead-a'] },
      // Scrambled reviewers downstream
      { id: 'rev-b', role: 'reviewer', group: 'beta', dependsOn: ['w-b1', 'w-b2'] },
      { id: 'rev-a', role: 'reviewer', group: 'alpha', dependsOn: ['w-a1', 'w-a2'] },
      { id: 'synth', role: 'synthesizer', group: 'delivery', dependsOn: ['rev-a', 'rev-b'] },
    ],
  });

  // Count edge crossings between adjacent layers
  const countLayerCrossings = (graph) => {
    let crossings = 0;
    const nodeById = new Map(graph.nodes.map(n => [n.id, n]));
    for (let li = 0; li < graph.layers.length - 1; li++) {
      const upper = graph.layers[li];
      const lower = graph.layers[li + 1];
      const upperPos = new Map(upper.map((id, idx) => [id, idx]));
      const lowerPos = new Map(lower.map((id, idx) => [id, idx]));
      const pairs = [];
      for (const childId of lower) {
        for (const depId of nodeById.get(childId).dependsOn) {
          if (upperPos.has(depId)) {
            pairs.push([upperPos.get(depId), lowerPos.get(childId)]);
          }
        }
      }
      for (let i = 0; i < pairs.length; i++) {
        for (let j = i + 1; j < pairs.length; j++) {
          const [u1, l1] = pairs[i];
          const [u2, l2] = pairs[j];
          if ((u1 < u2 && l1 > l2) || (u1 > u2 && l1 < l2)) crossings++;
        }
      }
    }
    return crossings;
  };

  assert.equal(countLayerCrossings(crossed), 0, `Expected 0 crossings after barycenter sweeps, layers=${JSON.stringify(crossed.layers)}`);
  assert.deepEqual(crossed.layers[1], ['lead-a', 'lead-b']);
  assert.deepEqual(crossed.layers[2], ['w-a1', 'w-a2', 'w-b1', 'w-b2']);
  assert.deepEqual(crossed.layers[3], ['rev-a', 'rev-b']);
});

test('BUILTIN_BLUEPRINTS V3: all 8 bilingual templates instantiate cleanly in standard & masterpiece modes, honor intakeContract, and selectBestFallbackBlueprint routes RU/EN prompts', () => {
  assert.equal(BUILTIN_BLUEPRINTS.length, 8);
  const expectedIds = [
    'builtin:ai-skill-engineering',
    'builtin:fullstack-service',
    'builtin:deep-research',
    'builtin:document-audit',
    'builtin:security-refactor',
    'builtin:frontend-masterpiece',
    'builtin:incident-postmortem',
    'builtin:rfc-prototype',
  ];
  assert.deepEqual(BUILTIN_BLUEPRINTS.map(b => b.id), expectedIds);

  for (const bp of BUILTIN_BLUEPRINTS) {
    assert.ok(bp.nameI18n?.en && bp.nameI18n?.ru, `Missing nameI18n on ${bp.id}`);
    assert.ok(bp.descriptionI18n?.en && bp.descriptionI18n?.ru, `Missing descriptionI18n on ${bp.id}`);
    assert.ok(bp.bestForI18n?.en && bp.bestForI18n?.ru, `Missing bestForI18n on ${bp.id}`);
    assert.ok(bp.deliverablesI18n?.en && bp.deliverablesI18n?.ru, `Missing deliverablesI18n on ${bp.id}`);
    assert.ok(bp.icon, `Missing icon on ${bp.id}`);
    assert.equal(bp.supportsMasterpieceExpansion, true, `Expected supportsMasterpieceExpansion on ${bp.id}`);
    assert.ok(Array.isArray(bp.masterpieceNodes) && bp.masterpieceNodes.length >= 10 && bp.masterpieceNodes.length <= 14,
      `Expected 10..14 masterpieceNodes on ${bp.id}, got ${bp.masterpieceNodes?.length}`);

    // Standard instantiation
    const stdGraph = instantiateBlueprint(bp, {
      objective: `Test standard ${bp.id}`,
      workspaceKind: bp.workspaceKind === 'artifact' ? 'artifact' : 'git',
      useWorktrees: bp.workspaceKind === 'git',
      ambitionMode: 'standard',
    });
    assert.ok(stdGraph.nodes.length >= 5, `Expected >=5 nodes on standard ${bp.id}`);
    assert.ok(stdGraph.nodes.every(n => Boolean(n.tier) && Boolean(n.group)), `Every node on ${bp.id} must have tier and group`);

    // Masterpiece instantiation (including git without worktrees to ensure integrator rewiring never breaks DAG)
    const mpGraph = instantiateBlueprint(bp, {
      objective: `Test masterpiece ${bp.id}`,
      workspaceKind: bp.workspaceKind === 'artifact' ? 'artifact' : 'git',
      useWorktrees: false,
      ambitionMode: 'masterpiece',
      intakeContract: {
        deliverables: ['SKILL.md with <2k tokens', 'Verified holdout JSON'],
        permissions: ['Read-only Telegram MCP'],
        clarifications: [{ question: 'Output language', answer: 'Russian' }],
      },
    });
    assert.ok(mpGraph.nodes.length >= 9, `Expected rich masterpiece graph on ${bp.id}, got ${mpGraph.nodes.length}`);
    const nonOrch = mpGraph.nodes.find(n => n.role !== 'orchestrator');
    assert.match(nonOrch.objective, /Required Deliverables:/);
    assert.match(nonOrch.objective, /Read-only Telegram MCP/);
    assert.match(nonOrch.objective, /Output language: Russian/);
    const synthOrBuilder = mpGraph.nodes.find(n => ['builder', 'synthesizer', 'benchmark'].includes(n.role));
    assert.ok(synthOrBuilder.acceptanceCriteria.includes('SKILL.md with <2k tokens'));

    // Roundtrip blueprint extraction preserves V3 tier/group/parentLeadId
    const extracted = extractBlueprintFromRun({ graph: mpGraph }, { name: `Saved ${bp.id}` });
    assert.ok(extracted.graphTemplate.nodes.every(n => Boolean(n.tier)));
  }

  // Fallback blueprint routing across Russian and English tasks
  assert.equal(
    selectBestFallbackBlueprint('Сделай офигенный скилл без context rot чтобы копировать мой стиль письма через MCP телеграмма').id,
    'builtin:ai-skill-engineering',
  );
  assert.equal(
    selectBestFallbackBlueprint('Почини зависание и краш в продакшене, сделай расследование инцидента и хирургический фикс').id,
    'builtin:incident-postmortem',
  );
  assert.equal(
    selectBestFallbackBlueprint('Проведи аудит кода на уязвимости, безопасность и рефакторинг').id,
    'builtin:security-refactor',
  );
  assert.equal(
    selectBestFallbackBlueprint('Сделай красивую дизайн-систему, фронтенд-интерфейс и плавные анимации').id,
    'builtin:frontend-masterpiece',
  );
  assert.equal(
    selectBestFallbackBlueprint('Напиши технический RFC, стратегию миграции и рабочий прототип').id,
    'builtin:rfc-prototype',
  );
  assert.equal(
    selectBestFallbackBlueprint('Запусти дата-пайплайн и аудит документов CSV с проверкой схем').id,
    'builtin:document-audit',
  );
  assert.equal(
    selectBestFallbackBlueprint('Проведи глубокое исследование и фактчек источников с отчётом').id,
    'builtin:deep-research',
  );
  assert.equal(
    selectBestFallbackBlueprint('Build a webhook billing service', { isGitRepo: true }, { primary: 'coding' }).id,
    'builtin:fullstack-service',
  );
});

test('artifact-browser: indexes, categorizes, prioritizes primaryEntryPath, truncates UTF-8 safely, detects binary, and blocks path traversal & symlink escape', async (t) => {
  const baseTmp = await mkdtemp(join(tmpdir(), 'af-art-test-'));
  const outsideFile = join(baseTmp, 'secret-outside.txt');
  await writeFile(outsideFile, 'TOP SECRET OUTSIDE RUN DIR');

  const runId = 'af-test-browser-1';
  const runRoot = join(baseTmp, '.dsh-factory', 'runs', runId);
  const artDir = join(runRoot, 'artifacts');

  await mkdir(join(artDir, 'synthesizer', 'skill'), { recursive: true });
  await mkdir(join(artDir, 'synthesizer', 'scripts'), { recursive: true });
  await mkdir(join(artDir, 'research-primary', 'data'), { recursive: true });
  await mkdir(join(artDir, 'node_modules', 'pkg'), { recursive: true });
  await mkdir(join(artDir, '.git'), { recursive: true });

  t.after(() => rm(baseTmp, { recursive: true, force: true }));

  await writeFile(join(runRoot, 'LEARNINGS.md'), '# Learnings\n');
  await writeFile(join(runRoot, 'MEMORY.md'), '# Memory\n');
  await writeFile(join(artDir, 'synthesizer', 'final-report.md'), `# Финальный отчёт\n${'Кириллица и метрики. '.repeat(30)}\n`);
  await writeFile(join(artDir, 'synthesizer', 'skill', 'SKILL.md'), '# Skill\n');
  await writeFile(join(artDir, 'synthesizer', 'skill', 'style_card.json'), '{"v":1}');
  await writeFile(join(artDir, 'synthesizer', 'scripts', 'verify_holdout.py'), 'print("ok")\n');
  await writeFile(join(artDir, 'synthesizer', 'scripts', 'helper.py'), 'print("hi")\n');
  await writeFile(join(artDir, 'research-primary', 'data', 'features.csv'), 'a,b\n1,2\n');
  await writeFile(join(artDir, 'research-primary', 'data', 'session_token.json'), '{"token":"redacted"}');
  await writeFile(join(artDir, 'research-primary', 'data', 'blob.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  await writeFile(join(artDir, 'node_modules', 'pkg', 'index.js'), 'ignored');
  await writeFile(join(artDir, '.git', 'HEAD'), 'ref: refs/heads/main');
  await symlink(outsideFile, join(artDir, 'escape-link.txt'));

  const run = { id: runId, workspaceRoot: baseTmp, artifactsDir: artDir };

  // 1. resolveRunRootDir safety checks
  assert.equal(resolveRunRootDir(run), runRoot);
  assert.throws(() => resolveRunRootDir({ id: runId, artifactsDir: '/etc/passwd' }), ValidationError);
  assert.throws(() => resolveRunRootDir({ id: '../etc', workspaceRoot: baseTmp }), ValidationError);

  // 2. Classification & sensitive detection
  assert.deepEqual(classifyArtifactFile('artifacts/synthesizer/final-report.md', 'final-report.md'), {
    category: 'primary',
    isPrimaryCandidate: true,
    sensitive: false,
  });
  assert.equal(classifyArtifactFile('artifacts/synthesizer/skill/SKILL.md', 'SKILL.md').isPrimaryCandidate, true);
  assert.equal(classifyArtifactFile('artifacts/synthesizer/scripts/verify_holdout.py', 'verify_holdout.py').category, 'benchmarks');
  assert.equal(classifyArtifactFile('artifacts/synthesizer/scripts/helper.py', 'helper.py').category, 'reusable_tools');
  assert.equal(classifyArtifactFile('LEARNINGS.md', 'LEARNINGS.md').category, 'meta');
  assert.equal(classifyArtifactFile('artifacts/research-primary/data/session_token.json', 'session_token.json').sensitive, true);
  assert.equal(classifyArtifactFile('.env.local', '.env.local').sensitive, true);
  assert.equal(classifyArtifactFile('certs/prod.pem', 'prod.pem').sensitive, true);
  assert.equal(classifyArtifactFile('data/user_pii.csv', 'user_pii.csv').sensitive, true);

  // 3. listRunArtifacts skips ignored dirs + escaping symlinks and picks primaryEntryPath
  const listing = await listRunArtifacts(run);
  assert.equal(listing.exists, true);
  assert.equal(listing.primaryEntryPath, 'artifacts/synthesizer/final-report.md');
  assert.ok(!listing.files.some(f => f.relPath.includes('node_modules')));
  assert.ok(!listing.files.some(f => f.relPath.includes('.git')));
  assert.ok(!listing.files.some(f => f.relPath.includes('escape-link.txt')));
  assert.equal(listing.categories.primary.length, 2); // final-report.md + SKILL.md
  assert.equal(listing.categories.benchmarks.length, 1); // verify_holdout.py
  assert.equal(listing.categories.reusable_tools.length, 2); // style_card.json + helper.py
  assert.equal(listing.categories.meta.length, 2); // LEARNINGS.md + MEMORY.md

  // 4. Bounded UTF-8 preview & binary detection
  const preview = await readRunArtifact(run, 'artifacts/synthesizer/final-report.md', { maxBytes: 45 });
  assert.equal(preview.truncated, true);
  assert.equal(preview.isBinary, false);
  assert.equal(preview.language, 'markdown');
  assert.equal(preview.category, 'primary');
  assert.ok(!preview.content.includes('\uFFFD'), 'Truncated UTF-8 Cyrillic text must not end with replacement char');

  const binPreview = await readRunArtifact(run, 'artifacts/research-primary/data/blob.bin');
  assert.equal(binPreview.isBinary, true);
  assert.equal(binPreview.content, null);

  // 5. Strict traversal & symlink escape rejections (+ in-root symlink works with O_NOFOLLOW after realpath)
  await symlink(join(artDir, 'synthesizer', 'skill', 'SKILL.md'), join(artDir, 'skill-alias.md'));
  const inRootAlias = await readRunArtifact(run, 'artifacts/skill-alias.md');
  assert.equal(inRootAlias.isBinary, false);
  assert.match(inRootAlias.content, /# Skill/);

  await assert.rejects(() => readRunArtifact(run, ''), ValidationError);
  await assert.rejects(() => readRunArtifact(run, '../secret-outside.txt'), ValidationError);
  await assert.rejects(() => readRunArtifact(run, 'artifacts/../../secret-outside.txt'), ValidationError);
  await assert.rejects(() => readRunArtifact(run, '/etc/passwd'), ValidationError);
  await assert.rejects(() => readRunArtifact(run, 'file:///etc/passwd'), ValidationError);
  await assert.rejects(() => readRunArtifact(run, 'a\0b.txt'), ValidationError);
  await assert.rejects(() => readRunArtifact(run, 'artifacts/escape-link.txt'), ValidationError);
});

test('Regression P1 #6 & P2 #11: artifact-subdir nodes never receive host repo defaultChecks, and object-shaped intakeContract.permissions formats granted & denied flags', () => {
  const hostChecks = [{ kind: 'shell', name: 'npm test', command: 'npm test' }];

  // P1 #6: Hybrid/artifact blueprints instantiated in a git repo must NOT attach host repo `npm test` to `artifact-subdir` nodes
  for (const id of ['builtin:ai-skill-engineering', 'builtin:document-audit', 'builtin:rfc-prototype']) {
    const bp = BUILTIN_BLUEPRINTS.find(b => b.id === id);
    const graph = instantiateBlueprint(bp, {
      objective: `Verify check isolation for ${id}`,
      workspaceKind: 'git',
      useWorktrees: true,
      defaultChecks: hostChecks,
      ambitionMode: 'masterpiece',
    });
    const artifactNodes = graph.nodes.filter(n => n.isolation === 'artifact-subdir');
    assert.ok(artifactNodes.length > 0, `Expected artifact-subdir nodes on ${id}`);
    for (const node of artifactNodes) {
      assert.equal(
        node.ralph?.checks?.length ?? 0,
        0,
        `Node "${node.id}" (${id}) has isolation="artifact-subdir" and must NOT inherit host repo defaultChecks`,
      );
    }
  }

  // Git-isolated builders & integrator in `fullstack-service` DO still receive host checks when workspaceKind='git'
  const fullstackBp = BUILTIN_BLUEPRINTS.find(b => b.id === 'builtin:fullstack-service');
  const gitGraph = instantiateBlueprint(fullstackBp, {
    objective: 'Build service in git repo',
    workspaceKind: 'git',
    useWorktrees: true,
    defaultChecks: hostChecks,
    ambitionMode: 'masterpiece',
  });
  assert.equal(gitGraph.nodes.find(n => n.id === 'builder-core').ralph.checks.length, 1);
  assert.equal(gitGraph.nodes.find(n => n.id === 'integrator').ralph.checks.length, 1);
  assert.equal(gitGraph.nodes.find(n => n.id === 'benchmark-e2e').ralph.checks.length, 1);

  // When workspaceKind='artifact', converted artifact-subdir nodes must NOT inherit host repo defaultChecks
  const artifactGraph = instantiateBlueprint(fullstackBp, {
    objective: 'Non-git prototype',
    workspaceKind: 'artifact',
    useWorktrees: false,
    defaultChecks: hostChecks,
  });
  assert.equal(artifactGraph.nodes.find(n => n.id === 'builder-core').isolation, 'artifact-subdir');
  assert.equal(artifactGraph.nodes.find(n => n.id === 'builder-core').ralph.checks.length, 0);

  // P2 #11: Object-shaped `intakeContract.permissions` (from IntakeEngine.finalizeIntake) formats granted & denied explicitly
  const skillBp = BUILTIN_BLUEPRINTS.find(b => b.id === 'builtin:ai-skill-engineering');
  const objPermGraph = instantiateBlueprint(skillBp, {
    objective: 'Build style skill with IntakeEngine contract',
    workspaceKind: 'hybrid',
    intakeContract: {
      summary: 'Ambition: masterpiece · Review rigor: adversarial',
      deliverables: ['SKILL.md', 'holdout.json'],
      permissions: {
        allowLocalInstall: false,
        allowRunServers: true,
        draftsOnly: true,
        dataScope: 'redacted-only',
      },
      clarifications: ['Never send real messages'],
    },
  });
  const builderObj = objPermGraph.nodes.find(n => n.id === 'builder-skill').objective;
  assert.match(builderObj, /Authorized Sources & Permissions:/);
  assert.match(builderObj, /Allowed \/ Enabled: allowRunServers, draftsOnly/);
  assert.match(builderObj, /Denied \/ Disabled: allowLocalInstall/);
  assert.match(builderObj, /- dataScope: redacted-only/);
  assert.match(builderObj, /Never send real messages/);
});

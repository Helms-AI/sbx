import type { RuntimeFactory } from '../src/plugins/runtime-port.ts';
import { runtimeProviders } from '../src/run/providers.ts';
import type { Kind, Tier } from '../src/detect/facts.ts';
import type { Proposal, Decision } from '../src/detect/proposal.ts';
import { executableIdentity } from '../src/trust/identity.ts';
import { DiscoveryError } from '../src/errors.ts';
type Scan = NonNullable<Parameters<typeof scanMachine>[0]>;
const choice = (decision: Decision) => {
  assert.ok(!('candidates' in decision));
  return decision;
};
import type { TestContext } from 'node:test';
import type { Machine } from '../src/detect/machine.ts';
import { present, field, json, objectField, listField } from './json.mts';
import assert from 'node:assert/strict';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import planSchema from '../schema/plan-v1.json' with { type: 'json' };
import first from '../schema/sandbox-v1alpha1.json' with { type: 'json' };
import second from '../schema/sandbox-v1alpha2.json' with { type: 'json' };
import { commands, dispatch } from '../src/commands/index.ts';
import { decodeYaml, toData } from '../src/compose/yaml.ts';
import { fact } from '../src/detect/facts.ts';
import { mergeFacts } from '../src/detect/index.ts';
import { managerTools, runtimeTools, safePath, scanMachine } from '../src/detect/machine.ts';
import { argvOf, decisionCodes } from '../src/detect/match.ts';
import { initDetected, proposeOverlay } from '../src/detect/propose.ts';
import { reconcileVersions, satisfies, versionsAgree } from '../src/detect/versions.ts';
import { compilePlan } from '../src/plan/compiler.ts';
import { planReport } from '../src/plan/report.ts';
import { createRegistry } from '../src/providers/registry.ts';
import { RunError } from '../src/run/errors.ts';
import { prepareRuntime } from '../src/run/preflight.ts';
import { runtimeValues } from '../src/run/values.ts';
import { reviewTrust } from '../src/trust/index.ts';
import { FakeEngine } from './conformance/fakes.ts';

const project = fileURLToPath(new URL('../', import.meta.url));
const bin = join(project, 'bin', 'sbx.ts');
const fixtures = join(project, 'test', 'fixtures');
const ref = (name: string) => '$' + '{' + name + '}';
const marker = 'tripwire-value-51c0de';

async function temporary(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'sbx-init-detect-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function treeOf(t: TestContext, files: Record<string, string>, base?: string) {
  const tree = join(await temporary(t), 'tree');
  await mkdir(tree);
  if (base) await cp(join(fixtures, 'detect', base), tree, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(tree, path)), { recursive: true });
    await writeFile(join(tree, path), text);
  }
  return tree;
}

// A machine with Docker running, Node 20.11 on PATH and the two service images already local.
const engine: Machine['engines'][number] = { port: 'runtime', instance: 'docker', type: 'docker', status: 'ready', capabilities: ['containers', 'images', 'mount'] };
const node = (version: string) => ({ node: { path: '/opt/tools/bin/node', version } });
const machineOf = (changes: Partial<Machine> = {}): Machine => ({
  version: 1, engines: [engine], runtimes: node('20.11.1'), managers: {}, images: ['postgres:16', 'redis:7'], ...changes,
});
const propose = (tree: string, changes: Partial<Machine> = {}, options: Partial<Parameters<typeof proposeOverlay>[0]> = {}) => {
  const calls: Scan[] = [];
  const scan = async (request: Scan = {}) => (calls.push(request), machineOf(changes));
  return proposeOverlay({ tree, envTemplates: true, scan, ...options }).then((result) => ({ ...result, calls }));
};
const worked = (t: TestContext, files: Record<string, string> = {}) => treeOf(t, {
  '.env.example': `DATABASE_URL=${marker}\nREDIS_URL=\nSTRIPE_SECRET_KEY=${marker}\n`, ...files,
}, 'worked');
const codes = ({ decisions }: Proposal) => decisions.map(({ code }) => code);
const rules = ({ matching }: Proposal) => Object.fromEntries(matching.map(({ item, rule }) => [item, rule]));
const raw = <K extends Kind>(kind: K, fields: Parameters<typeof fact<K>>[1], tier: Tier, detector: string, file: string, line = 1) => ({ ...fact(kind, fields, { path: file }, line), tier, detector });
const version = (value: string, tier: Tier, detector: string, file: string) => raw('runtime-version', { runtime: 'node', version: value }, tier, detector, file);

const workedDraft = `# Drafted by sbx init --detect from the files named below. Nothing was run.
# Review every line. A line marked REVIEW is a guess. Then run trust review and enroll.
#
# DECISION NEEDED (DETECT_ENVIRONMENT): STRIPE_SECRET_KEY (from .env.example). Choose drop, or bind to a fake.
apiVersion: sandbox/v1alpha2
source: {kind: detected}
services:
  web:
    run: native          # evidence: package.json:6 (configured); node 20.11.1 matches .nvmrc:1
    argv: [npm, run, dev, --, --port, "${ref('services.web.hostPort')}"]
    endpoint: {port: auto}  # the run chooses the port and passes it as SBX_PORT
    needs: [migrate, redis]
  postgres:
    run: container       # evidence: .github/workflows/ci.yml:14 (declared); also prisma/schema.prisma:2 (configured), package-lock.json:15 (inferred), package.json:13 (inferred); postgres recipe
    image: postgres:16
    endpoint: {port: 5432}  # evidence: .github/workflows/ci.yml:18 (declared)
  redis:
    run: container       # evidence: .github/workflows/ci.yml:20 (declared); also package-lock.json:9 (inferred), package.json:11 (inferred); redis recipe
    image: redis:7
    endpoint: {port: 6379}  # evidence: .github/workflows/ci.yml:22 (declared)
jobs:
  migrate:
    stage: beforeReady   # evidence: prisma/migrations/0001_init/migration.sql:1 (configured)
    argv: [npx, prisma, migrate, deploy]
    needs: [postgres]
environment:
  - services: [web, migrate]
    bind:
      # REVIEW: evidence: .env.example:1 (inferred); matched to postgres
      DATABASE_URL: "postgres://postgres:${ref('generated.pg-password')}@127.0.0.1:${ref('services.postgres.hostPort')}/postgres"
      # REVIEW: evidence: .env.example:2 (inferred); matched to redis
      REDIS_URL: "redis://127.0.0.1:${ref('services.redis.hostPort')}"
  - services: [postgres]
    bind:
      # evidence: .github/workflows/ci.yml:16 (declared); postgres recipe generates it, a value is never read
      POSTGRES_PASSWORD: "${ref('generated.pg-password')}"
  # DECISION NEEDED: STRIPE_SECRET_KEY (from .env.example). Choose drop, or bind to a fake.
`;

void test('runtime versions that continue each other, or satisfy a range, agree, and the most specific one is kept', () => {
  assert.equal(reconcileVersions(['20', '20.11.1']), '20.11.1');
  assert.equal(reconcileVersions(['3.12.4', '3.12', '3']), '3.12.4');
  assert.equal(reconcileVersions(['>=20', '20.11']), '20.11');
  assert.equal(reconcileVersions(['^20.1', '~20.11', '20.11.3']), '20.11.3');
  assert.equal(reconcileVersions(['>=18 <21', 'v20']), 'v20');
  assert.equal(reconcileVersions(['20', '20']), '20');
  // Real disagreements, and anything that is not a version, are left for a person.
  for (const values of [['18', '20'], ['20.11', '20.12'], ['20', '20.11', '20.12'], ['<20', '20.1'], ['>=22', '20'], ['^20.5', '20.4'],
    ['>=18', '>=20'], ['lts/iron', '20'], ['18 || 20', '20']]) {
    assert.equal(reconcileVersions(values), undefined, values.join(' and '));
  }
  assert.deepEqual([versionsAgree('20', '20.11.1'), versionsAgree('18', '20'), versionsAgree('stable', 'stable')], [true, false, true]);
  assert.deepEqual([satisfies('20.11.1', '20'), satisfies('20.11.1', '>=20'), satisfies('18.19.0', '20'), satisfies('22.1.0', undefined),
    satisfies('3.12.4', '3.12'), satisfies('3.11.9', '3.12')], [true, true, false, true, true, false]);
});

void test('merge keeps the most specific agreeing runtime version with all of its evidence, and still raises real conflicts', () => {
  const facts = [
    version('20', 'configured', 'runtime-versions', '.nvmrc'), version('20.11.1', 'configured', 'runtime-versions', '.tool-versions'),
    version('>=20', 'configured', 'plug-in', 'engines.json'), version('20.11', 'inferred', 'lockfile-hints', 'package-lock.json'),
    version('18', 'suggested', 'task-runners', 'Makefile'),
  ];
  for (const order of [facts, [...facts].reverse()]) {
    const { facts: [merged], decisions } = mergeFacts(order);
    assert.ok(merged);
    assert.deepEqual(decisions, []);
    assert.deepEqual([merged.version, merged.tier, merged.conflicts], ['20.11.1', 'configured', undefined]);
    assert.deepEqual(merged.evidence.map(({ file }) => file), ['.nvmrc', '.tool-versions', 'engines.json']);
    // A lower fact that the kept version continues agrees with it. One that names another version does not.
    assert.deepEqual(merged.overridden.map(({ version: value, agrees }) => [value, agrees]), [['20.11', true], ['18', false]]);
  }
  const python = ([['3.12', '.python-version'], ['3.12.4', '.tool-versions']] as const)
    .map(([value, file]) => raw('runtime-version', { runtime: 'python', version: value }, 'configured', 'runtime-versions', file));
  assert.equal(mergeFacts(python).facts[0]?.version, '3.12.4');

  const split = mergeFacts([present(facts[0]), version('18', 'configured', 'github-actions-services', 'ci.yml')]);
  assert.equal(split.facts[0]?.version, undefined);
  assert.deepEqual(split.decisions.map(({ code, fields, candidates }) => [code, fields, candidates.map(({ version: value }) => value)]),
    [['DETECT_CONFLICT', ['version'], ['18', '20']]]);
  // Only runtime versions are reconciled. Two images of one service are still two choices.
  const images = mergeFacts(['16', '16.3'].map((value) =>
    raw('service-need', { service: 'postgres', version: value, image: `postgres:${value}` }, 'declared', 'compose', `${value}.yaml`)));
  assert.deepEqual(images.decisions.map(({ code }) => code), ['DETECT_CONFLICT']);
});

void test('the worked example drafts the overlay of the design, with evidence on every line, and it compiles to a plan', async (t) => {
  const tree = await worked(t);
  const result = await propose(tree);
  assert.equal(result.version, 1);
  assert.equal(result.draft, workedDraft);
  assert.deepEqual([result.apiVersion, result.file, result.written], ['sandbox/v1alpha2', '.sbx/sandbox.yaml', undefined]);
  assert.deepEqual(await readdir(tree), (await readdir(join(fixtures, 'detect', 'worked'))).concat('.env.example').sort());

  // The proposal table of the design.
  assert.deepEqual(result.proposal, [
    { item: 'web', proposal: 'Native, `npm run dev`, port bound to `SBX_PORT`', tier: 'configured',
      evidence: 'Configured: package.json line 6. node 20.11.1 found, matching .nvmrc.' },
    { item: 'postgres', proposal: 'Container `postgres:16`, postgres recipe, generated password', tier: 'declared',
      evidence: 'Declared: .github/workflows/ci.yml line 14. Agrees with prisma/schema.prisma, package-lock.json, package.json.' },
    { item: 'redis', proposal: 'Container `redis:7`, redis recipe', tier: 'declared',
      evidence: 'Declared: .github/workflows/ci.yml line 20. Agrees with package-lock.json, package.json.' },
    { item: 'migrate', proposal: 'Job `npx prisma migrate deploy`, beforeReady, needs postgres', tier: 'configured',
      evidence: 'Configured: prisma/migrations/0001_init/migration.sql line 1.' },
    { item: 'DATABASE_URL', proposal: "Bind to the run's postgres address and generated password", tier: 'inferred',
      evidence: 'Inferred: key from .env.example, matched to postgres.' },
    { item: 'REDIS_URL', proposal: "Bind to the run's redis address", tier: 'inferred',
      evidence: 'Inferred: key from .env.example, matched to redis.' },
    { item: 'STRIPE_SECRET_KEY', proposal: 'Open decision: drop, or bind to a fake', code: 'DETECT_ENVIRONMENT',
      evidence: 'STRIPE_SECRET_KEY (from .env.example). Choose drop, or bind to a fake.' },
  ]);
  // Every choice names its rule, the facts behind it and what the machine showed.
  assert.deepEqual(result.matching.map(({ item, kind, runner, rule }) => [item, kind, runner, rule]), [
    ['web', 'app', 'native', 'native-runtime'], ['postgres', 'service', 'container', 'service-recipe'],
    ['redis', 'service', 'container', 'service-recipe'], ['migrate', 'job', 'native', 'job-app-runner'],
    ['DATABASE_URL', 'environment', undefined, 'env-connection'], ['REDIS_URL', 'environment', undefined, 'env-connection'],
  ]);
  const [web, postgres] = result.matching;
  assert.ok(web && postgres);
  assert.equal(web.why, 'web: native, because Node 20.11.1 is installed and .nvmrc asks for 20.');
  assert.deepEqual([web.facts, web.machine], [[{ file: 'package.json', line: 6, tier: 'configured' }], ['node 20.11.1 at /opt/tools/bin/node']]);
  assert.deepEqual([postgres.facts, postgres.machine],
    [[{ file: '.github/workflows/ci.yml', line: 14, tier: 'declared' }], ['postgres:16 is local on docker']]);
  assert.deepEqual(result.decisions.map(choice).map(({ code, item, kind }) => [code, item, kind]), [['DETECT_ENVIRONMENT', 'STRIPE_SECRET_KEY', 'environment']]);
  assert.deepEqual(result.unresolved, result.decisions);
  for (const { code } of result.decisions) assert.ok(decisionCodes.includes(code), code);
  // The scan was asked once, for the images the facts name and the runtime images of the fallback.
  assert.deepEqual(result.calls.map(({ tree: root, repositories }) => [root, repositories?.includes('postgres'), repositories?.includes('redis'),
    repositories?.includes('node')]), [[tree, true, true, true]]);

  // The text and the data are one overlay.
  assert.deepEqual(result.overlay, toData(decodeYaml(result.draft, 'draft.yaml')));
  assert.deepEqual(field(result.overlay, 'services', 'web'), {
    run: 'native', argv: ['npm', 'run', 'dev', '--', '--port', ref('services.web.hostPort')], endpoint: { port: 'auto' },
    needs: ['migrate', 'redis'],
  });
  assert.deepEqual(field(result.overlay, 'source'), { kind: 'detected' });
  // Every line that holds a choice from a file names the file, the line and the tier.
  const cited = result.draft.split('\n').filter((row) => /^\s+(?:run|stage): /.test(row) || /^\s+# (?:REVIEW: )?evidence/.test(row));
  assert.equal(cited.length, 7);
  for (const row of cited) assert.match(row, /# (?:REVIEW: )?evidence: \S+:\d+ \((?:declared|configured|inferred)\)/, row);
  // A guess is marked for review. A declared or configured choice is not.
  assert.deepEqual(result.draft.split('\n').filter((row) => row.includes('REVIEW:')).map((row) => /evidence: (\S+)/.exec(row)?.[1]),
    ['.env.example:1', '.env.example:2']);

  // Written, the overlay is found by the planner and compiles with no other input.
  const written = await initDetected({ tree, envTemplates: true, scan: async () => machineOf() }, true);
  assert.equal(written.written, '.sbx/sandbox.yaml');
  assert.equal(await readFile(join(tree, '.sbx/sandbox.yaml'), 'utf8'), workedDraft);
  const plan = await compilePlan({ tree });
  assert.deepEqual([plan.valid, plan.overlay, plan.inventory.source, plan.defaults, plan.issues],
    [true, '.sbx/sandbox.yaml', { kind: 'detected', path: '.sbx/sandbox.yaml' }, 'explicit', []]);
  assert.deepEqual(plan.workloads.map(({ id, run, role, image, origin }) => [id, run, role, image, origin]), [
    ['web', 'native', 'long-running', undefined, 'overlay'], ['postgres', 'container', 'long-running', 'postgres:16', 'overlay'],
    ['redis', 'container', 'long-running', 'redis:7', 'overlay'], ['migrate', 'native', 'job', undefined, 'job'],
  ]);
  assert.deepEqual(plan.jobs.map(({ id, stage, status }) => [id, stage, status]), [['migrate', 'beforeReady', 'planned']]);
  const env = (id: string) => Object.fromEntries(present(plan.workloads.find((workload) => workload.id === id)).environment.map(({ key, value }) => [key, value]));
  assert.deepEqual(Object.keys(env('web')), ['DATABASE_URL', 'REDIS_URL']);
  assert.deepEqual(Object.keys(env('migrate')), ['DATABASE_URL', 'REDIS_URL']);
  assert.deepEqual(env('postgres')['POSTGRES_PASSWORD'], {
    kind: 'reference', path: 'generated.pg-password', namespace: 'generated', target: undefined, field: 'pg-password', phase: 'generated',
    type: 'string', domain: 'string',
  });
  const ajv = new Ajv({ allErrors: true, strict: true, strictRequired: false, strictTypes: false });
  ajv.addSchema(planSchema);
  for (const [name, value] of [['compiled', plan], ['report', planReport(plan, true)]]) {
    const validate = ajv.getSchema(`${planSchema.$id}#/definitions/${name}`);
    assert.ok(validate);
    assert.ok(validate(json(JSON.stringify(value))), `${name}: ${ajv.errorsText(validate.errors)}`);
  }

  // The plan was compiled from the overlay alone. Changing or removing the files detection read changes nothing.
  await rm(join(tree, '.nvmrc'));
  await rm(join(tree, '.github'), { recursive: true });
  await writeFile(join(tree, 'package.json'), '{"scripts": {"dev": "another-server"}}');
  assert.deepEqual(json(JSON.stringify(await compilePlan({ tree }))), json(JSON.stringify(plan)));
});

void test('a generated value is absent from the plan, the report and the review, and is one fresh value in each run', async (t) => {
  const tree = await worked(t);
  await initDetected({ tree, envTemplates: true, scan: async () => machineOf() }, true);
  const plan = await compilePlan({ tree });
  const workloads = new Map(plan.workloads.map((workload) => [workload.id, workload]));
  const endpoints = new Map([['postgres', [{ host: '127.0.0.1', port: 41001 }]], ['redis', [{ host: '127.0.0.1', port: 41002 }]],
    ['web', [{ host: '127.0.0.1', port: 41003 }]]]);
  const runs = [1, 2].map(() => runtimeValues(plan, workloads, endpoints));
  const [password, other] = runs.map((values) => values.environment(present(workloads.get('postgres')))['POSTGRES_PASSWORD']);
  assert.ok(password && other);
  assert.match(password, /^[a-f0-9]{48}$/);
  assert.notEqual(password, other);
  const values = present(runs[0]);
  // Present at run time, the same for the service and for everything that connects to it, and redacted from logs.
  for (const id of ['web', 'migrate']) {
    assert.deepEqual(values.environment(present(workloads.get(id))), {
      DATABASE_URL: `postgres://postgres:${password}@127.0.0.1:41001/postgres`, REDIS_URL: 'redis://127.0.0.1:41002',
    });
  }
  assert.deepEqual(values.argv(present(workloads.get('web')).argvData, present(workloads.get('web'))), ['npm', 'run', 'dev', '--', '--port', '41003']);
  assert.deepEqual(values.secrets, [password]);

  // Tool identities for the review. The guard never runs these files.
  const base = dirname(tree);
  const [grantStore, tools] = [join(base, 'grants'), join(base, 'tools')];
  await Promise.all([grantStore, tools].map((path) => mkdir(path, { mode: 0o700 })));
  for (const name of ['npm', 'npx']) await writeFile(join(tools, name), '#!/bin/sh\nexit 40\n', { mode: 0o700 });
  const review = await reviewTrust({ tree }, { launcher: bin, grantStore, executableDirs: [tools] });
  assert.ok(review.capabilities.some(({ kind, id, scope }) => kind === 'environment' && id === 'postgres' && scope['key'] === 'POSTGRES_PASSWORD'));
  assert.ok(!review.capabilities.some(({ kind, scope }) => kind === 'mount' && scope['kind'] === 'tree'));
  for (const text of [plan, planReport(plan, true), review].map((value) => JSON.stringify(value))) {
    for (const secret of [password, other]) assert.ok(!text.includes(secret));
    assert.doesNotMatch(text, /[a-f0-9]{48}(?![a-f0-9])(?<![a-f0-9]{49})/);
  }
  assert.ok(JSON.stringify(plan).includes('generated.pg-password'));

  // The run accepts the plan: the job and the app find their tools through the grant.
  const executables = await Promise.all(['web', 'migrate'].map(async id => ({
    id, phase: 'native', ...await executableIdentity(join(tools, id === 'web' ? 'npm' : 'npx'), 'TRUST_EXECUTABLE', path => assert.equal(dirname(path), tools)),
  })));
  const prepared = prepareRuntime(plan, executables, new FakeEngine());
  assert.deepEqual(prepared.order.map(({ id }) => id), ['postgres', 'redis', 'migrate', 'web']);
  assert.equal(prepared.mounts.size, 0);
});

void test('init --detect --write creates a private file once and never replaces an overlay', async (t) => {
  const tree = await worked(t);
  const scan = async () => machineOf();
  const first = await initDetected({ tree, scan }, true);
  const path = join(tree, '.sbx/sandbox.yaml');
  const saved = await readFile(path, 'utf8');
  assert.equal(saved, first.draft);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(join(tree, '.sbx'))).mode & 0o077, 0);
  await assert.rejects(initDetected({ tree, envTemplates: true, scan }, true),
    (error) => error instanceof DiscoveryError && error.code === 'CONFIG_EXISTS' && error.location?.file === '.sbx/sandbox.yaml');
  assert.equal(await readFile(path, 'utf8'), saved);
  // Without --write nothing is touched, and the proposal is still given.
  assert.equal((await initDetected({ tree, scan }, false)).written, undefined);

  // Any overlay the tree already holds stops the write, wherever it is.
  const other = await worked(t, { 'sandbox.yaml': 'apiVersion: sandbox/v1alpha1\n' });
  await assert.rejects(initDetected({ tree: other, scan }, true), (error) => error instanceof DiscoveryError && error.code === 'CONFIG_EXISTS' && error.location?.file === 'sandbox.yaml');
  assert.deepEqual((await readdir(other)).includes('.sbx'), false);
  // A link in place of the folder would send the file out of the tree.
  const linked = await worked(t);
  const outside = join(dirname(linked), 'outside');
  await mkdir(outside);
  await symlink(outside, join(linked, '.sbx'));
  await assert.rejects(initDetected({ tree: linked, scan }, true), { code: 'PATH_OUTSIDE_TREE' });
  assert.deepEqual(await readdir(outside), []);
  // A dangling link at the file itself is not followed either.
  const dangling = await worked(t);
  await mkdir(join(dangling, '.sbx'));
  await symlink(join(dirname(dangling), 'elsewhere.yaml'), join(dangling, '.sbx/sandbox.yaml'));
  await assert.rejects(initDetected({ tree: dangling, scan }, true), { code: 'CONFIG_EXISTS' });
  assert.deepEqual((await readdir(dirname(dangling))).includes('elsewhere.yaml'), false);
});

void test('no value of a secret reaches the proposal, the draft or the written overlay', async (t) => {
  const tree = await worked(t, {
    '.env': `STRIPE_SECRET_KEY=${marker}\n`,
    '.env.example': `DATABASE_URL=postgres://app:${marker}@db.invalid/app\nSTRIPE_SECRET_KEY="${marker}"\nexport API_TOKEN=${marker}\n`,
    '.github/workflows/ci.yml': (await readFile(join(fixtures, 'detect/worked/.github/workflows/ci.yml'), 'utf8'))
      .replace('invented-ci-password', marker).replace('- run: npm test', `- run: npm test\n        env:\n          TOKEN: ${marker}`),
    'package.json': (await readFile(join(fixtures, 'detect/worked/package.json'), 'utf8'))
      .replace('"next dev"', `"API_KEY=${marker} next dev"`),
  });
  const result = await initDetected({ tree, envTemplates: true, scan: async () => machineOf() }, true);
  const saved = await readFile(join(tree, '.sbx/sandbox.yaml'), 'utf8');
  for (const text of [JSON.stringify(result), saved]) assert.ok(!text.includes(marker));
  // Key names are kept. Each one without a safe binding is a decision, and none carries a value.
  assert.deepEqual(result.decisions.map(choice).map(({ code, item }) => [code, item]),
    [['DETECT_ENVIRONMENT', 'API_TOKEN'], ['DETECT_ENVIRONMENT', 'STRIPE_SECRET_KEY']]);
  assert.match(saved, /POSTGRES_PASSWORD: "\$\{generated\.pg-password\}"/);
  assert.match(saved, /# DECISION NEEDED: API_TOKEN \(from \.env\.example\)\. Choose drop, or bind to a fake\./);
  // Without --env-templates the template is not opened at all, so its keys are not even named.
  const closed = await proposeOverlay({ tree: await worked(t), scan: async () => machineOf() });
  assert.doesNotMatch(closed.draft, /DATABASE_URL|STRIPE/);
  assert.deepEqual(closed.decisions, []);
});

void test('the app runs natively only with the right runtime, and otherwise falls back or becomes a decision', async (t) => {
  const tree = await worked(t);
  const old = await propose(tree, { runtimes: node('18.19.0') });
  assert.deepEqual([rules(old)['web'], codes(old).includes('DETECT_RUNTIME_VERSION')], ['native-runtime', true]);
  const decision = choice(present(old.decisions.find(({ code }) => code === 'DETECT_RUNTIME_VERSION')));
  assert.deepEqual([decision.item, decision.runtime, decision.wanted, decision.found], ['web', 'node', '20', '18.19.0']);
  assert.match(decision.message, /^Node 18\.19\.0 is installed and \.nvmrc asks for 20\. Install Node 20 or make node:20 local .* sbx installs nothing\.$/);
  assert.match(old.draft, /run: native +# evidence: package\.json:6 \(configured\); DECISION NEEDED: node 18\.19\.0 does not match \.nvmrc:1/);
  assert.equal(old.matching[0]?.why, 'web: undecided, because Node 18.19.0 is installed and .nvmrc asks for 20.');

  const missing = await propose(tree, { runtimes: {} });
  assert.deepEqual(missing.decisions.filter(({ code }) => code.startsWith('DETECT_RUNTIME')).map(choice).map(({ code, runtime, wanted }) => [code, runtime, wanted]),
    [['DETECT_RUNTIME_MISSING', 'node', '20']]);
  assert.deepEqual(missing.matching[0]?.machine, ['node is not on PATH']);

  // The runtime image is used only when it is already local and the engine can mount the tree.
  const fallback = await propose(tree, { runtimes: {}, images: ['postgres:16', 'redis:7', 'node:20'] });
  assert.deepEqual([rules(fallback)['web'], fallback.matching[0]?.runner], ['runtime-image', 'container']);
  assert.equal(fallback.matching[0]?.why, 'web: container node:20 with the tree mounted read-only, because Node is not installed.');
  assert.deepEqual(field(fallback.overlay, 'services', 'web'), {
    run: 'container', image: 'node:20', mount: { path: '.', target: '/workspace' },
    argv: ['npm', 'run', 'dev', '--', '--port', '3000', '--hostname', '0.0.0.0'], endpoint: { port: 3000 }, needs: ['postgres', 'redis'],
  });
  // It is never silent: the mount is a decision, the line is marked, and the job has no runner to share.
  assert.deepEqual(codes(fallback), ['DETECT_MOUNT', 'DETECT_JOB', 'DETECT_ENVIRONMENT']);
  assert.match(present(fallback.decisions[0]).message, /mounted read-only at \/workspace\. The container can read every file there\./);
  assert.match(fallback.draft, /mount: \{path: "\.", target: \/workspace\} +# REVIEW: gives the container this directory of the tree, read-only/);
  assert.match(fallback.draft, /DATABASE_URL: "postgres:\/\/postgres:\$\{generated\.pg-password\}@\$\{services\.postgres\.host\}:\$\{services\.postgres\.port\}\/postgres"/);
  assert.equal(objectField(fallback.overlay)['jobs'], undefined);
  for (const changes of [
    { runtimes: {}, images: ['postgres:16', 'redis:7', 'node:22'] },
    { runtimes: {}, images: ['node:20'], engines: [{ ...engine, capabilities: ['containers', 'images'] }] },
    { runtimes: {}, images: [], engines: [{ ...engine, status: 'missing' as const, code: 'ENGINE_SOCKET_REQUIRED' }] },
  ]) {
    const result = await propose(tree, changes);
    assert.ok(codes(result).includes('DETECT_RUNTIME_MISSING') && !codes(result).includes('DETECT_MOUNT'), JSON.stringify(changes));
    assert.equal(objectField(result.overlay, 'services', 'web')['mount'], undefined);
  }
});

void test('a backing service runs from its recipe at the named version, the nearest local one, or becomes a decision', async (t) => {
  const tree = await worked(t);
  const nearest = await propose(tree, { images: ['postgres:14', 'postgres:15.4', 'postgres:18-alpine', 'docker.io/library/redis:7'] });
  assert.deepEqual([rules(nearest)['postgres'], rules(nearest)['redis']], ['service-nearest', 'service-recipe']);
  assert.equal(field(nearest.overlay, 'services', 'postgres', 'image'), 'postgres:15.4');
  assert.deepEqual(nearest.decisions.filter(({ code }) => code !== 'DETECT_ENVIRONMENT').map(choice).map(({ code, item, wanted, nearest: image }) =>
    [code, item, wanted, image]), [['DETECT_VERSION_NEAREST', 'postgres', 'postgres:16', 'postgres:15.4']]);
  assert.match(nearest.draft, /DECISION NEEDED: postgres:16 is not local, this is the nearest\n +image: postgres:15\.4/);

  const absent = await propose(tree, { images: ['redis:7'] });
  assert.deepEqual(absent.decisions.filter(({ code }) => code !== 'DETECT_ENVIRONMENT').map(choice).map(({ code, item, image }) => [code, item, image]),
    [['DETECT_IMAGE_NOT_LOCAL', 'postgres', 'postgres:16']]);
  assert.match(present(absent.decisions[0]).message, /sbx never pulls an image/);
  // The proposal is still drafted in full, for a person to settle.
  assert.equal(field(absent.overlay, 'services', 'postgres', 'image'), 'postgres:16');

  const unbound = await propose(tree, { images: [], engines: [{ port: 'runtime', type: 'docker', status: 'missing', code: 'ENGINE_SOCKET_REQUIRED' }] });
  assert.deepEqual(unbound.decisions.filter(({ code }) => code === 'PROVIDER_UNBOUND').map(choice).map(({ items, engine: type, reason }) => [items, type, reason]),
    [[['postgres', 'redis'], 'docker', 'ENGINE_SOCKET_REQUIRED']]);
  assert.match(present(unbound.decisions.find(({ code }) => code === 'PROVIDER_UNBOUND')).message, /Set up docker: pass --docker-socket/);
  assert.ok(!codes(unbound).includes('DETECT_IMAGE_NOT_LOCAL'));
});

void test('other needs: an image no recipe knows, an outside API, a shell command, a job with no command and an ambiguous key', async (t) => {
  const tree = await treeOf(t, {
    'package.json': JSON.stringify({ scripts: { start: 'node server.js' }, dependencies: { '@aws-sdk/client-s3': '3', mongodb: '6', mysql2: '3' } }, null, 2),
    '.github/workflows/ci.yml': 'jobs:\n  test:\n    services:\n      mongo:\n        image: mongo:7\n',
    'migrations/001_init.sql': 'CREATE TABLE lamp (id int);\n',
    '.env.example': 'DATABASE_URL=\nMONGO_URL=\nPORT=\n',
  });
  const result = await propose(tree, { runtimes: node('22.3.0'), images: ['mongo:7', 'mysql:8.4'] });
  assert.deepEqual(rules(result), { web: 'native-runtime', mongo: 'service-image', mysql: 'service-nearest', MONGO_URL: 'env-connection' });
  assert.deepEqual(result.decisions.map(choice).map(({ code, item }) => [code, item]), [
    ['DETECT_VERSION_NEAREST', 'mysql'], ['DETECT_EXTERNAL_API', 's3'], ['DETECT_JOB', 'migrate'],
    ['DETECT_ENVIRONMENT', 'DATABASE_URL'], ['DETECT_ENVIRONMENT', 'PORT'],
  ]);
  assert.match(present(result.decisions[3]).message, /^DATABASE_URL \(from \.env\.example\) could mean mongo or mysql\. Choose one\.$/);
  // No file names the version, so the runtime is taken as it is. No framework names a port flag, so PORT is suggested.
  assert.equal(result.matching[0]?.why, 'web: native, because Node 22.3.0 is installed and the repo names no version.');
  assert.deepEqual(field(result.overlay, 'services'), {
    web: { run: 'native', argv: ['npm', 'run', 'start'], endpoint: { port: 'auto' }, needs: ['mongo', 'mysql'] },
    mongo: { run: 'container', image: 'mongo:7', endpoint: { port: 27017 } },
    mysql: { run: 'container', image: 'mysql:8.4', endpoint: { port: 3306 } },
  });
  assert.deepEqual(field(result.overlay, 'environment'), [
    { services: ['web'], bind: { MONGO_URL: `mongodb://127.0.0.1:${ref('services.mongo.hostPort')}`, PORT: ref('services.web.hostPort') } },
    { services: ['mysql'], bind: { MYSQL_ROOT_PASSWORD: ref('generated.mysql-password') } },
  ]);
  // Inferred services and default ports are marked for review.
  assert.match(result.draft, /mysql:\n +run: container +# REVIEW: evidence: package\.json:\d+ \(inferred\)/);
  assert.match(result.draft, /endpoint: \{port: 3306\} +# REVIEW: the usual port, no file names it/);
  assert.match(result.draft, /# REVIEW: most servers read PORT/);
  await initDetected({ tree, envTemplates: true, scan: async () => machineOf({ runtimes: node('22.3.0'), images: ['mongo:7', 'mysql:8.4'] }) }, true);
  assert.equal((await compilePlan({ tree })).valid, true);

  const shell = await treeOf(t, { Procfile: 'web: bundle exec rails s -p $PORT && echo done\n', 'compose.yaml':
    'services:\n  api:\n    image: example.invalid/api:1\n' });
  const hard = await propose(shell, { images: [] });
  assert.deepEqual(hard.decisions.map(choice).map(({ code, item }) => [code, item]), [['DETECT_IMAGE_NOT_LOCAL', 'api'], ['DETECT_COMMAND', 'web']]);
  assert.deepEqual([rules(hard), field(hard.overlay, 'services')], [{ api: 'declared-image' }, { api: { run: 'container', image: 'example.invalid/api:1' } }]);
  assert.deepEqual([argvOf('npm run dev'), argvOf('a && b'), argvOf('echo $HOME'), argvOf('x; y'), argvOf(''), argvOf('a "b c"')],
    [['npm', 'run', 'dev'], undefined, undefined, undefined, undefined, undefined]);
});

void test('--app drafts one app of a monorepo, and without it the choice stays open', async (t) => {
  const files = {
    'apps/shop/package.json': JSON.stringify({ scripts: { dev: 'vite' }, devDependencies: { vite: '5' } }, null, 2),
    'apps/shop/.nvmrc': '20\n', 'apps/shop/.env.example': 'REDIS_URL=\n',
    'apps/desk/package.json': JSON.stringify({ scripts: { dev: 'vite' } }, null, 2),
    '.github/workflows/ci.yml': 'jobs:\n  test:\n    services:\n      redis:\n        image: redis:7\n',
  };
  const tree = await treeOf(t, files);
  const open = await propose(tree);
  assert.deepEqual(open.decisions.filter(decision => 'candidates' in decision && decision.kind === 'app').map(decision => {
    assert.ok('candidates' in decision);
    return [decision.code, decision.candidates.map(({ path }) => path)];
  }),
    [['DETECT_CONFLICT', ['apps/desk', 'apps/shop']]]);
  const chosen = await propose(tree, {}, { app: 'apps/shop' });
  assert.deepEqual([chosen.app, chosen.decisions], ['apps/shop', []]);
  assert.deepEqual(field(chosen.overlay, 'services', 'web'), {
    run: 'native', argv: ['npm', 'run', 'dev', '--', '--port', ref('services.web.hostPort')], cwd: 'apps/shop', endpoint: { port: 'auto' },
    needs: ['redis'],
  });
  assert.deepEqual(field(chosen.overlay, 'environment'), [{ services: ['web'], bind: { REDIS_URL: `redis://127.0.0.1:${ref('services.redis.hostPort')}` } }]);
  await initDetected({ tree, app: 'apps/shop', envTemplates: true, scan: async () => machineOf() }, true);
  assert.equal((await compilePlan({ tree })).workloads.find(({ id }) => id === 'web')?.cwd, 'apps/shop');
  await assert.rejects(propose(tree, {}, { app: '../outside' }), { code: 'PATH_OUTSIDE_TREE' });
});

void test('the machine scan never runs anything from the tree, and asks each tool only for its version', async (t) => {
  const tree = await worked(t);
  const base = dirname(tree);
  const fired = join(base, 'fired');
  const trap = `#!/bin/sh\necho ran >> ${fired}\necho v99.9.9\n`;
  // Fake tools planted where a careless scan would find them.
  for (const directory of ['node_modules/.bin', 'bin', 'tools/deep']) {
    await mkdir(join(tree, directory), { recursive: true });
    for (const name of ['node', 'npm', 'python3', 'go']) await writeFile(join(tree, directory, name), trap, { mode: 0o755 });
  }
  // Outside the tree: a folder that is a link into it, a folder whose tool is a link into it, and one real tool.
  const [alias, linked, real, configHome] = [join(base, 'alias'), join(base, 'linked'), join(base, 'real'), join(base, 'config')];
  await symlink(join(tree, 'bin'), alias);
  await Promise.all([linked, real, configHome].map((path) => mkdir(path)));
  await symlink(join(tree, 'bin/node'), join(linked, 'node'));
  await symlink(process.execPath, join(real, 'node'));
  await writeFile(join(real, 'ruby'), trap, { mode: 0o644 }); // Not executable, so not a tool.
  const PATH = [join(tree, 'node_modules/.bin'), join(tree, 'bin'), `${tree}/tools/../tools/deep`, alias, linked, '', '.', 'bin',
    'node_modules/.bin', join(base, 'absent'), real].join(':');
  assert.deepEqual(await safePath(tree, { PATH }), [linked, real]);
  assert.deepEqual(await safePath(tree, {}), []);

  // The real scan: one question to the one real tool, from outside the tree.
  const cwd = process.cwd();
  process.chdir(tree);
  t.after(() => process.chdir(cwd));
  const machine = await scanMachine({ tree, env: { PATH }, wiring: { configHome } });
  process.chdir(cwd);
  assert.deepEqual(machine.runtimes, { node: { path: join(real, 'node'), version: process.versions.node } });
  assert.deepEqual([machine.managers, machine.images], [{}, []]);
  // No machine settings name a socket, so the engine is reported as missing and nothing is opened.
  assert.deepEqual(machine.engines.map(({ port, type, status, code }) => [port, type, status, code]),
    [['runtime', 'docker', 'missing', 'ENGINE_SOCKET_REQUIRED']]);
  await assert.rejects(stat(fired), { code: 'ENOENT' });

  // With a recording runner: fixed names, fixed arguments, a path that is never in the tree.
  const asked: Parameters<NonNullable<Scan['run']>>[] = [];
  const run: NonNullable<Scan['run']> = async (path, args, directories) => (asked.push([path, args, directories]), 'tool 1.2.3\n');
  const full = await scanMachine({ tree, env: { PATH }, wiring: { configHome }, run });
  assert.deepEqual(asked, [[join(real, 'node'), ['--version'], [linked, real]]]);
  assert.deepEqual(full.runtimes, { node: { path: join(real, 'node'), version: '1.2.3' } });
  for (const { names, args } of [...Object.values(runtimeTools), ...Object.values(managerTools)]) {
    assert.ok(names.every((name) => /^[a-z0-9]+$/.test(name)) && args.length === 1 && ['--version', 'version'].includes(present(args[0])));
  }
  await assert.rejects(stat(fired), { code: 'ENOENT' });

  // A proposal built from a given machine runs nothing at all.
  const env = process.env['PATH'];
  process.env['PATH'] = PATH;
  t.after(() => { process.env['PATH'] = env; });
  const result = await propose(tree, { runtimes: {} });
  process.env['PATH'] = env;
  assert.equal(result.calls.length, 1);
  await assert.rejects(stat(fired), { code: 'ENOENT' });
});

void test('the scan asks a ready engine who it is and which images it holds, and creates nothing', async (t) => {
  const tree = await worked(t);
  const configHome = join(dirname(tree), 'config');
  await mkdir(join(configHome, 'sbx'), { recursive: true });
  await writeFile(join(configHome, 'sbx/config.yaml'), 'apiVersion: sbx.config/v1alpha1\nproviders:\n  desk: {type: fake}\nbindings:\n  runtime: desk\n');
  const engines: FakeEngine[] = [];
  type Change = (opened: FakeEngine) => void;
  const open = (change?: Change) => () => {
    const opened = Object.assign(new FakeEngine(), { images: async () => ['postgres:16', 'postgres:15', 'docker.io/library/redis:7', 'example.invalid/other:1', 'postgres:16'] });
    opened.close = () => opened.calls.push('close');
    change?.(opened);
    engines.push(opened);
    const unexpected = (): never => assert.fail('scan attempted a runtime operation');
    return {
      type: opened.type, capabilities: () => opened.capabilities(), identify: () => opened.identify(),
      images: opened.images, close: () => opened.close(), image: unexpected, plan: unexpected,
      create: unexpected, inspect: unexpected, find: unexpected, start: unexpected, state: unexpected,
      exec: unexpected, logs: unexpected, remove: unexpected,
    };
  };
  const registryOf = (change?: Change) => {
    const registry = createRegistry<RuntimeFactory>('runtime', ['open']);
    registry.register({ type: 'fake', workloads: 'container', capabilities: ['containers', 'images'], open: open(change) });
    registry.register(runtimeProviders.get('native'));
    return registry;
  };
  const registry = registryOf();
  const run = async () => undefined;
  const machine = await scanMachine({ tree, env: { PATH: '' }, run, wiring: { configHome, registry }, repositories: ['postgres', 'redis'] });
  assert.deepEqual(machine.engines, [{
    port: 'runtime', instance: 'desk', type: 'fake', capabilities: ['containers', 'images'], status: 'ready', identity: 'fake:engine-one',
  }]);
  assert.deepEqual(machine.images, ['docker.io/library/redis:7', 'postgres:15', 'postgres:16']);
  assert.deepEqual([engines.length, engines[0]?.calls, engines[0]?.mutations, engines[0]?.objects.size], [1, ['identify', 'close'], [], 0]);
  // An engine that does not answer is reported, with its code, and is still closed.
  const offline = registryOf((opened) => {
    opened.identify = async () => { throw new RunError('ENGINE_UNAVAILABLE', 'The engine did not answer.'); };
  });
  const down = await scanMachine({ tree, env: { PATH: '' }, run, wiring: { configHome, registry: offline } });
  assert.deepEqual(down.engines.map(({ status, code }) => [status, code]), [['missing', 'ENGINE_UNAVAILABLE']]);
  assert.deepEqual([down.images, engines[1]?.calls], [[], ['close']]);
});

void test('sandbox/v1alpha2 adds to v1alpha1 and changes nothing in it', async (t) => {
  // The schema is v1alpha1 with the explicit v1alpha2 additions and nothing else.
  const expected = structuredClone(first);
  const added = second.definitions;
  Object.assign(expected, { title: second.title, description: second.description });
  expected.properties.apiVersion = { const: 'sandbox/v1alpha2' };
  Object.assign(expected.properties, { defaultProfile: second.properties.defaultProfile, templates: second.properties.templates });
  Object.assign(expected.properties.source.properties, { kind: {
    description: second.properties.source.properties.kind.description, enum: ['compose', 'overlay', 'plugin', 'detected'],
  } });
  Object.assign(expected.properties.source, { if: { properties: { kind: { enum: ['overlay', 'detected'] } } } });
  for (const name of ['templateId', 'templateMounts', 'treeMount', 'inlineRoute', 'serviceRoute', 'inlineCheck', 'serviceCheck', 'templateService'] as const) {
    Object.assign(expected.definitions, { [name]: added[name] });
  }
  Object.assign(expected.definitions.mounts.items.properties, { lifecycle: { enum: ['run', 'persistent'] } });
  Object.assign(expected.definitions.service.properties, {
    use: { $ref: '#/definitions/id' }, mount: { $ref: '#/definitions/treeMount' },
    route: { $ref: '#/definitions/serviceRoute' }, check: { $ref: '#/definitions/serviceCheck' },
  });
  Object.assign(expected.definitions.instance.properties, {
    maxTtlSeconds: { type: 'integer', minimum: 1 }, isolation: { enum: ['shared-vm', 'vm-per-container'] },
  });
  Object.assign(expected.definitions.check.properties, { services: { $ref: '#/definitions/ids' } });
  const choices: object[] = expected.definitions.rule.properties.services.oneOf;
  choices.splice(1, 0, present(added.rule.properties.services.oneOf[1]));
  Object.assign(expected.definitions, { profile: added.profile, env: { description: added.env.description, ...first.definitions.env } });
  assert.deepEqual(second, expected);
  assert.deepEqual(added.treeMount.required, ['path', 'target']);
  assert.equal(added.treeMount.additionalProperties, false);

  // The same overlay under either version compiles to the same plan, and no existing plan gains a key.
  const cases = { sundial: await readFile(join(fixtures, 'sundial/sandbox.yaml'), 'utf8'),
    kiln: 'apiVersion: sandbox/v1alpha1\nsource: {kind: compose, path: compose.yaml}\ndefaults: compose-local\n' };
  for (const [fixture, text] of Object.entries(cases)) {
    const tree = join(await temporary(t), fixture);
    await cp(join(fixtures, fixture), tree, { recursive: true });
    await writeFile(join(tree, 'sandbox.yaml'), text);
    const before = JSON.stringify(await compilePlan({ tree, draft: true }));
    assert.doesNotMatch(before, /"mount"|"generated"|detected/);
    await writeFile(join(tree, 'sandbox.yaml'), text.replace('sandbox/v1alpha1', 'sandbox/v1alpha2'));
    assert.equal(JSON.stringify(await compilePlan({ tree, draft: true })), before);
  }

  // What v1alpha2 adds is refused under v1alpha1.
  const tree = await treeOf(t, {});
  const overlay = (apiVersion: string, fields: object) => writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({ apiVersion, ...fields }));
  const lamp = { run: 'native', argv: ['lamp'] };
  const additions: [object, string][] = [
    [{ source: { kind: 'detected' }, services: { lamp } }, 'INVALID_OVERLAY'],
    [{ source: { kind: 'overlay' }, instance: { maxTtlSeconds: 60 }, services: { lamp } }, 'INVALID_OVERLAY'],
    [{ source: { kind: 'overlay' }, instance: { isolation: 'shared-vm' }, services: { lamp } }, 'INVALID_OVERLAY'],
    [{ source: { kind: 'overlay' }, services: { lamp: { ...lamp, workload: { env: { A: 'lit' } } } }, environment: [{ services: ['lamp'], drop: ['A'] }] }, 'INVALID_OVERLAY'],
    [{ source: { kind: 'overlay' }, services: { lamp: { run: 'container', image: 'lamp:1', workload: {}, mount: { path: '.', target: '/w' } } } },
      'INVALID_OVERLAY'],
    [{ source: { kind: 'overlay' }, services: { lamp: { ...lamp, workload: { env: { A: null } } } },
      environment: [{ services: 'lamp', bind: { A: ref('generated.a') } }] }, 'INVALID_REFERENCE'],
    [{ source: { kind: 'overlay' }, templates: { base: lamp }, services: { lamp: { use: 'base', workload: {} } } }, 'INVALID_OVERLAY'],
    [{ source: { kind: 'overlay' }, defaultProfile: 'one', services: { lamp: { ...lamp, workload: {} } }, profiles: { one: { services: ['lamp'] } } }, 'INVALID_OVERLAY'],
  ];
  for (const [fields, code] of additions) {
    await overlay('sandbox/v1alpha1', fields);
    await assert.rejects(compilePlan({ tree }), { code }, JSON.stringify(fields));
    await overlay('sandbox/v1alpha2', fields);
    assert.equal((await compilePlan({ tree })).valid, true, JSON.stringify(fields));
  }
  await overlay('sandbox/v1alpha3', {});
  await assert.rejects(compilePlan({ tree }), { code: 'UNSUPPORTED_VERSION' });

  // A detected overlay is still checked like any other: a rule for an unknown workload, a path field on
  // the source, a generated value where it cannot be kept private, and a malformed name are all refused.
  const detected = (fields: object) => overlay('sandbox/v1alpha2', { source: { kind: 'detected' }, services: { lamp }, ...fields });
  for (const [fields, code] of [
    [{ environment: [{ services: ['moth'], bind: { A: 'b' } }] }, 'STALE_SELECTOR'],
    [{ source: { kind: 'detected', path: 'compose.yaml' } }, 'INVALID_OVERLAY'],
    [{ services: { lamp: { ...lamp, outputs: { key: { type: 'string', from: ref('generated.a') } } } } }, 'INVALID_REFERENCE'],
    [{ environment: [{ services: ['lamp'], bind: { A: ref('generated.Not_A_Name') } }] }, 'INVALID_REFERENCE'],
    [{ services: { lamp: { ...lamp, endpoint: { port: ref('generated.a') } } } }, 'INVALID_REFERENCE'],
    [{ services: { lamp: { ...lamp, mount: { path: '.', target: '/w' } } } }, 'INVALID_RUNNER_FIELD'],
  ] as const) {
    await detected(fields);
    await assert.rejects(compilePlan({ tree }), { code }, JSON.stringify(fields));
  }
});

void test('init keeps its earlier behavior, and the detection flags belong to --detect', async (t) => {
  const tree = await worked(t);
  const config = join(dirname(tree), 'config');
  await mkdir(config);
  const saved = { PATH: process.env['PATH'], XDG_CONFIG_HOME: process.env['XDG_CONFIG_HOME'] };
  // The command scans the real machine. An empty PATH and empty settings keep that to nothing.
  Object.assign(process.env, { PATH: '', XDG_CONFIG_HOME: config });
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) value === undefined ? delete process.env[name] : process.env[name] = value;
  });
  const run = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const exitCode = await dispatch(commands, argv, { launcher: bin, out: (text) => out.push(text), err: (text) => err.push(text) });
    return { exitCode, result: out.length ? objectField(json(present(out[0]))) : {},
      error: err.length ? field(json(present(err[0])), 'error', 'code') : undefined };
  };
  for (const argv of [['init', '--app', 'apps'], ['init', '--env-templates'], ['init', '--docker-socket', '/s'],
    ['init', '--detect', '--config', 'sandbox.yaml'], ['init', '--detect', '--compose', 'compose.yaml'], ['init', '--detect', 'extra']]) {
    assert.deepEqual([(await run(...argv, '--tree', tree)).error, argv.join(' ')], ['INVALID_ARGUMENT', argv.join(' ')]);
  }
  const printed = await run('init', '--detect', '--env-templates', '--tree', tree);
  assert.equal(printed.exitCode, 0);
  assert.deepEqual(Object.keys(printed.result), ['version', 'tree', 'apiVersion', 'file', 'draft', 'overlay', 'proposal', 'matching', 'decisions',
    'unresolved', 'machine', 'warnings', 'limits']);
  assert.deepEqual([field(printed.result, 'version'), field(printed.result, 'machine', 'runtimes'), field(printed.result, 'machine', 'engines', 0, 'status')], [1, {}, 'missing']);
  assert.deepEqual(listField(printed.result, 'decisions').map(item => field(item, 'code')), ['DETECT_RUNTIME_MISSING', 'PROVIDER_UNBOUND', 'DETECT_ENVIRONMENT']);
  assert.deepEqual(await readdir(tree), (await readdir(tree)).filter((name) => name !== '.sbx'));
  const written = await run('init', '--detect', '--write', '--tree', tree);
  assert.deepEqual([written.exitCode, written.result['written']], [0, '.sbx/sandbox.yaml']);
  assert.equal((await run('init', '--detect', '--write', '--tree', tree)).error, 'CONFIG_EXISTS');

  // Plain init: the same result keys, the same file, the same version as before.
  const plain = await treeOf(t, { 'compose.yaml': 'services:\n  glaze: {image: "redis:alpine"}\n' });
  const draft = await run('init', '--tree', plain);
  assert.deepEqual(draft.result, { version: 1, overlay: { apiVersion: 'sandbox/v1alpha1', source: { kind: 'compose', path: 'compose.yaml' },
    defaults: 'compose-local' }, unresolved: [] });
  assert.equal((await run('init', '--write', '--tree', plain)).result['written'], 'sandbox.yaml');
  assert.match(await readFile(join(plain, 'sandbox.yaml'), 'utf8'), /^apiVersion: sandbox\/v1alpha1\n/);
  await chmod(join(plain, 'sandbox.yaml'), 0o644);
});

void test('an inventory-only runtime can omit image listing and supply additional probe details', async t => {
  const { testProviders } = await import('../src/wiring/report.ts');
  const tree = await worked(t);
  const configHome = join(dirname(tree), 'config');
  await mkdir(join(configHome, 'sbx'), { recursive: true });
  await writeFile(join(configHome, 'sbx/config.yaml'), 'apiVersion: sbx.config/v1alpha1\nproviders:\n  desk: {type: fake}\nbindings:\n  runtime: desk\n');
  const registry = createRegistry<RuntimeFactory>('runtime', ['open']);
  const unexpected = (): never => assert.fail('unexpected runtime operation');
  let broken = false;
  const runtime = { type: 'fake', capabilities: () => ['containers'], async identify() {
    if (broken) throw new TypeError('broken provider');
    return 'fixture';
  }, describe: async () => ({ version: 'local' }), close() {}, image: unexpected, plan: unexpected, create: unexpected,
  inspect: unexpected, find: unexpected, start: unexpected, state: unexpected, exec: unexpected, logs: unexpected, remove: unexpected };
  registry.register({ type: 'fake', workloads: 'container', capabilities: ['containers'], open: () => runtime });
  registry.register(runtimeProviders.get('native'));
  const wiring = { tree, configHome, registry };
  const env = { PATH: configHome };
  await writeFile(join(configHome, 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const result = await scanMachine({ tree, env, wiring });
  assert.deepEqual(result.images, []);
  assert.deepEqual(result.runtimes, {});
  assert.deepEqual((await testProviders(wiring, 'desk')).results[0]?.details, { version: 'local' });
  broken = true;
  await assert.rejects(scanMachine({ tree, env, wiring }), /broken provider/);
  await assert.rejects(testProviders(wiring, 'desk'), /broken provider/);
});

void test('proposal limits and explicit harness selection apply to suggestion-only evidence', async t => {
  const tree = await treeOf(t, {});
  const configHome = join(dirname(tree), 'config');
  await mkdir(join(configHome, 'sbx'), { recursive: true });
  const script = join(import.meta.dirname, 'fixtures/agents/decisions.mts');
  const facts = [{ kind: 'start-command', workload: 'web', command: 'node ' + 'page '.repeat(46),
    source: { file: 'README.md', line: 1 } }];
  const command = [process.execPath, script, 'reply', JSON.stringify({ facts })];
  await writeFile(join(configHome, 'sbx/config.yaml'), JSON.stringify({
    apiVersion: 'sbx.config/v1alpha1', ai: { harnesses: { helper: { type: 'acp', command } } },
  }));
  await writeFile(join(tree, 'README.md'), 'sample');
  await writeFile(join(tree, '.devcontainer.json'), '{"image":"node:22"}');
  const proposal = await propose(tree, {}, { suggest: true, harness: 'helper', agentSettings: { configHome },
    agentLimits: { files: 2 }, limits: { maxDepth: 5 } });
  assert.ok(proposal.calls[0]?.repositories?.includes('node'));
  assert.ok(proposal.decisions.some(row => row.code === 'DETECT_SUGGESTED' && row.message.includes('...')));
  assert.doesNotMatch(proposal.draft, /(page ){46}/);
});

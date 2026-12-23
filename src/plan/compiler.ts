import type { Options } from '../plugins/provider.ts';
import type { Pin } from '../plugins/store.ts';
import type { Scalar } from './overlay.ts';
import type { Capabilities, Compiled, Draft, Issue, Plan, PlannedCheck, Work } from './contracts.ts';
export interface PlanRequest {
  tree?: string | undefined; compose?: string | undefined; config?: string | undefined; profile?: string | undefined;
  input?: readonly string[] | undefined; 'plugin-store'?: string | undefined; plugins?: Options;
}
interface InitReport {
  version: 1; unresolved: Issue[]; written?: string;
  overlay: { apiVersion: string; defaults: Draft['defaults']; source: {kind: string; path?: string; reader?: string} };
}
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { DiscoveryError } from '../errors.ts';
import { inventoryVersion } from '../inventory.ts';
import { selectPlugin } from '../plugins/provider.ts';
import { loadRecipes } from '../recipes/index.ts';
import { readTree } from '../tree.ts';
import { apiVersion, defaultConfig, detectedVersion, fail, readOverlay } from './config.ts';
import { compileEngineOptions } from './engines.ts';
import { classifyEnvironment, coverEnvFiles, makeEnvironmentRules } from './environment.ts';
import { expandOverlay, parseCliInputs, resolvePositiveSelection } from './expand.ts';
import { checkGraph, runnable } from './graph.ts';
import {
  compileChecks, compileJobs, compileListeners, compileOutputs, compileRoutes, compileWorkloadValues, matchRouteTarget, readListeners,
} from './runtime.ts';
import { compileInputs, valueCompiler } from './values.ts';
import { walkPlan } from './walk.ts';
import { classifyWorkload, createInventory, isSelected, planProfiles } from './workloads.ts';

export const planVersion = 1;

type VolumeBinding = Work['storage'][number];
function checkVolumeBindings(mounts: readonly VolumeBinding[]): void {
  const lifetimes = new Map<string, VolumeBinding['lifetime']>();
  const writers = new Set<string>();
  for (const { source, lifetime, readOnly, location } of mounts) {
    if (lifetimes.has(source) && lifetimes.get(source) !== lifetime) {
      fail('INVALID_ATTACHMENT', 'A named volume cannot mix run and persistent lifetimes.', location);
    }
    lifetimes.set(source, lifetime);
    if (lifetime === 'persistent' && !readOnly) {
      if (writers.has(source)) fail('INVALID_ATTACHMENT', 'A persistent volume permits one writable mount.', location);
      writers.add(source);
    }
  }
}

// A volume lives in one virtual machine, so containers in machines of their own have none in common.
function checkSeparateVolumes(containers: Capabilities['containers']): void {
  const owners = new Map<string, string>();
  for (const { id, storage } of containers) {
    for (const { source, location } of storage) {
      const owner = owners.get(source) ?? id;
      if (owner !== id) {
        fail('INVALID_ATTACHMENT', `"${owner}" and "${id}" share the volume "${source}", which containers in virtual machines of their own cannot. Use \`isolation: shared-vm\`.`, location);
      }
      owners.set(source, id);
    }
  }
}

// Builds the capability scopes from the plan walk, so a scope cannot name a part the walk does not visit.
function capabilities(plan: Compiled): Capabilities {
  const scopes: Capabilities = {
    network: null, containers: [], native: [], listeners: [], routes: [], jobs: [], probes: [], checks: [],
  };
  walkPlan(plan, {
    workload(workload) {
      if (!workload.active || !runnable(workload)) return;
      const { id, run, probe } = workload;
      if (run === 'container') {
        const { image, imageSource, build, ports, storage, networkAliases, mount } = workload;
        // A plan without a tree mount or an image source gains no key, so its capabilities are unchanged.
        scopes.containers.push({
          id, image, ...(imageSource && { imageSource }), build, ports, storage, networkAliases, ...(mount && { mount }),
        });
      }
      if (run === 'native') {
        const { cwd, argv, endpoint, watch } = workload;
        if (!Array.isArray(argv) || !argv[0]) fail('MISSING_RUNNER_INPUT', 'Missing native command.', workload.location);
        scopes.native.push({ id, cwd, executable: argv[0], endpoint, watch });
      }
      if (probe) scopes.probes.push({ id, probe });
    },
    listener: (listener) => scopes.listeners.push(listener),
    route: (route) => scopes.routes.push(route),
    job(job) {
      if (job.seed || !['inactive', 'skipped'].includes(job.status)) scopes.jobs.push(job);
    },
    check({ id, argv, url, authenticated, mutating }) {
      scopes.checks.push({ id, executable: argv?.[0]?.kind === 'literal' ? argv[0].value : undefined, url, authenticated, mutating });
    },
  });
  if (scopes.containers.length) scopes.network = { kind: 'private', lifetime: 'run', ...(plan.instance.isolation && { isolation: plan.instance.isolation }) };
  checkVolumeBindings(scopes.containers.flatMap(({ storage }) => storage));
  if (plan.instance.isolation === 'vm-per-container') checkSeparateVolumes(scopes.containers);
  return scopes;
}

// `plugins` says where plug-ins come from: `{ store, pins, roots }`. A command passes its
// `--plugin-store` flag, and the trust preflight adds the versions the grant approved. Every
// plug-in the plan uses besides its reader is listed under `plugins`, so a grant can pin it.
export function compilePlan(options?: PlanRequest & {draft?: false}): Promise<Plan>;
export function compilePlan(options: PlanRequest & {draft: true}): Promise<Draft>;
export async function compilePlan({
  tree = process.cwd(), compose, config: requestedConfig, profile, input, draft = false, 'plugin-store': pluginStore,
  plugins = pluginStore === undefined ? {} : { store: pluginStore },
}: PlanRequest & { draft?: boolean } = {}): Promise<Draft | Plan> {
  const workspace = await readTree(tree);
  plugins = { roots: [workspace.root], ...plugins };
  const used = new Map<string, Pin>();
  const use = (...items: Pin[]) => items.forEach((plugin) => used.set(plugin.name, plugin));
  const rawConfig = await readOverlay(workspace.root, requestedConfig);
  const cliInputs = parseCliInputs(input);
  const { config, effectiveProfile, defaultProfile, profileSpecs } = expandOverlay(rawConfig, profile);
  const [inventory, origins] = await createInventory(workspace, config, compose, plugins);
  const defaults = config.data.defaults ?? (inventory.source.kind === 'compose' ? 'compose-local' : 'explicit');
  const { selected, profiles } = planProfiles(config, inventory, effectiveProfile, profileSpecs);
  const issues: Issue[] = [];
  const plans = new Map<string, Work>();
  const declaredVolumes = new Set(inventory.storage.map(({ id }) => id));
  const sources = new Map(inventory.workloads.map((workload) => [workload.id, workload]));
  for (const source of inventory.workloads) {
    const origin = origins.get(source.id);
    if (!origin) fail('INVALID_REFERENCE', 'Missing inventory origin.', source.location);
    const plan = await classifyWorkload(source, origin, config, defaults, workspace, declaredVolumes);
    const active = isSelected(source, selected) && plan.run !== 'exclude';
    plans.set(source.id, { ...plan, active, references: [] });
    if (!plan.run) {
      issues.push({
        code: 'UNCOVERED_WORKLOAD', workload: source.id, active, location: source.location,
        message: 'Choose native, container, fake or exclude for this workload.',
      });
    }
    coverEnvFiles(source, config, active, issues);
  }
  const inputs = await compileInputs(config, workspace.root, {
    profileInputs: selected.inputs ?? {},
    cliInputs,
    profileName: selected.name ?? null,
  });
  // Also validate unselected profiles' input values so mistakes in another profile fail up front.
  for (const [pName, p] of profiles) {
    if (!pName || pName === selected.name || !Object.keys(p.inputs ?? {}).length) continue;
    await compileInputs(config, workspace.root, { profileInputs: p.inputs ?? {}, profileName: pName });
  }
  const { ttlSeconds, maxTtlSeconds, expireWhenTreeVanishes, isolation } = config.data.instance ?? {};
  if (ttlSeconds !== undefined && maxTtlSeconds !== undefined && ttlSeconds > maxTtlSeconds) {
    fail('INVALID_LIFETIME', 'ttlSeconds is longer than maxTtlSeconds.', config.at('instance', 'ttlSeconds'));
  }
  const listeners = readListeners(config);
  const identities = Object.keys(config.data.identities ?? {}).sort();
  const values = valueCompiler(plans, inputs, listeners, new Set(identities), { generated: config.version === detectedVersion });
  const recipes = await loadRecipes(workspace.root, plugins);
  use(...recipes.plugins);
  classifyEnvironment(inventory, plans, config, makeEnvironmentRules(inventory, config), defaults, issues, values, recipes);
  if (issues.length && !draft) {
    const error = new DiscoveryError('UNCOVERED', 'Workload or environment classification is incomplete.', issues[0]?.location);
    throw Object.assign(error, { issues });
  }
  const workloads = [...plans.values()];
  if (draft && issues.length) return { inventory, defaults, issues };
  const warnings = await compileEngineOptions(plans, config);
  const sourced = workloads.filter(({ imageSource }) => imageSource);
  // Loaded only for a plan that names an image source, so every other plan compiles as before.
  if (sourced.length) await (await import('./images.ts')).compileImageSources(sourced, config, workspace.root, plugins, use);
  await compileListeners(listeners, config, values, workspace.root);
  compileWorkloadValues(plans, values);
  compileOutputs(plans, values);
  let jobs = await compileJobs(config, plans, inputs, workspace, selected, sources, recipes, plugins, use);
  for (const p of profiles.values()) {
    if (!p.positive) continue;
    const resolved = resolvePositiveSelection(p, plans, config.data.jobs);
    if (!resolved) continue;
    p.activeIds = resolved.activeIds;
    p.provenance = resolved.provenance;
  }
  if (selected.positive && selected.activeIds && selected.provenance) {
    const { activeIds, provenance } = selected;
    for (const plan of plans.values()) {
      plan.active = activeIds.has(plan.id) && plan.run !== 'exclude';
      const selection = provenance.get(plan.id);
      if (selection) plan.selection = selection;
    }
    jobs = jobs.map((job) => {
      const enabledInput = job.enabledBy ? inputs.get(job.enabledBy) : undefined;
      const enabled = enabledInput ? (enabledInput.value ?? enabledInput.default) : undefined;
      const active = activeIds.has(job.id);
      const status = !active ? 'inactive' : enabled === false ? 'skipped' : job.enabledBy && enabled === undefined ? 'conditional' : 'planned';
      return { ...job, status };
    });
  }
  checkGraph(plans, inventory.workloads, profiles, selected, config);
  const { routes, allRoutes } = compileRoutes(config, plans, sources, listeners, profiles, selected);
  const rawChecks = compileChecks(config, values);
  const scopedChecks = config.version === detectedVersion;
  const checks: PlannedCheck[] = [];
  for (const { requiredServices, ...check } of rawChecks) {
    if (check.runner) use((await selectPlugin('check', check.runner, { ...plugins, location: check.location })).plugin);
    for (const serviceId of requiredServices) {
      if (!plans.has(serviceId)) fail('INVALID_REFERENCE', `Check "${check.id}" names unknown service "${serviceId}".`, check.location);
    }
    const routeTarget = matchRouteTarget(check.url, allRoutes);
    const needed = [...new Set([
      ...check.references.map((edge) => edge.target),
      ...requiredServices,
      ...(routeTarget ? [routeTarget] : []),
    ])];
    if (!scopedChecks) {
      for (const edge of check.references) {
        if (!plans.get(edge.target)?.active) fail('INVALID_REFERENCE', 'A check requires an endpoint available in the selected profile.', edge.location);
      }
      checks.push(check);
      continue;
    }
    if (needed.every((targetId) => plans.get(targetId)?.active)) {
      checks.push(check);
    }
  }
  const selectedInputs: Record<string, Scalar> = {};
  for (const [key, spec] of inputs) {
    if (spec.value !== undefined) selectedInputs[key] = spec.value;
  }
  const plan: Compiled = {
    version: planVersion, valid: true, inventory, defaults, issues, overlay: config.file,
    ...(config.frontend && { frontend: config.frontend }),
    profile: {
      name: selected.name ?? null,
      ...(defaultProfile !== null && { defaultProfile }),
      ...(selected.positive && {
        services: selected.directServices,
        ...(selected.directJobs !== null && { jobs: selected.directJobs }),
      }),
      ...(Object.keys(selectedInputs).length && { inputs: selectedInputs }),
      sourceProfiles: selected.sourceProfiles,
      include: selected.include,
      omit: selected.omit,
    },
    workloads: workloads.map(({ locations, ...workload }) => workload), inputs: Object.fromEntries(inputs), instance: {
      ttlSeconds, ...(maxTtlSeconds !== undefined && { maxTtlSeconds }), expireWhenTreeVanishes, ...(isolation && { isolation }),
      listeners: [...listeners.values()],
    },
    routes, checks, jobs, ...(identities.length && { identities }), ...(warnings.length && { warnings }),
    ...(used.size && { plugins: [...used.values()].sort((a, b) => a.name.localeCompare(b.name)) }),
  };
  return { ...plan, capabilities: capabilities(plan) };
}

export async function initOverlay(options: PlanRequest, write?: boolean): Promise<InitReport> {
  const { inventory, defaults, issues } = await compilePlan({ ...options, draft: true });
  const { source: original } = inventory;
  const { kind } = original;
  const source = kind === 'compose' ? { kind, path: original.path } : kind === 'plugin' ? { kind, reader: original.reader } : { kind: 'overlay' };
  const overlay = { apiVersion, source, defaults };
  if (write) {
    const location = { file: defaultConfig, line: 1, column: 1 };
    try {
      await writeFile(join(inventory.tree.root, defaultConfig), stringify(overlay), { flag: 'wx' });
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
      fail('CONFIG_EXISTS', 'The overlay already exists.', location);
    }
  }
  return { version: inventoryVersion, overlay, unresolved: issues, ...(write ? { written: defaultConfig } : {}) };
}

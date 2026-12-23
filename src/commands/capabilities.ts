import type { Action } from './dispatch.ts';
import { readdir } from 'node:fs/promises';
import packageManifest from '../../package.json' with { type: 'json' };
import { failures } from './options.ts';

/**
 * Features a client may depend on, each with the version of its contract. Raise a number only for a
 * change that breaks a client, and never reuse a name.
 */
const features = { watch: 1, detach: 1, lifetime: 1, logs: 1, exec: 1, usage: 1, imagePull: 1, signedApproval: 1, machine: 1, isolation: 1 } as const;

export interface CapabilitiesReport {
  readonly version: 1;
  readonly packageVersion: string;
  readonly commands: readonly string[];
  readonly features: Readonly<Record<string, number>>;
  readonly runtimes: readonly { readonly type: string; readonly workloads: string; readonly capabilities: readonly string[] }[];
  readonly schemas: Readonly<Record<string, readonly string[]>>;
}

async function publishedSchemas(): Promise<CapabilitiesReport['schemas']> {
  const schemas = new Map<string, string[]>();
  for (const file of (await readdir(new URL('../../schema/', import.meta.url))).sort()) {
    const [, name, version] = /^([a-z-]+)-(v\d[a-z0-9]*)\.json$/.exec(file) ?? [];
    if (name && version) schemas.set(name, [...schemas.get(name) ?? [], version]);
  }
  return Object.fromEntries(schemas);
}

/** Reports what this version can do. It reads the installed package only. */
export function capabilitiesCommand(commandTypes: () => readonly string[]): Action {
  return {
    type: 'capabilities',
    usage: ['capabilities [--json]'],
    options: {},
    async execute(): Promise<CapabilitiesReport> {
      const { runtimeProviders } = await import('../run/providers.ts');
      return {
        version: 1, packageVersion: packageManifest.version, commands: commandTypes(), features: { ...features },
        runtimes: runtimeProviders.types().map((type) => {
          const { workloads, capabilities } = runtimeProviders.get(type);
          return { type, workloads, capabilities };
        }),
        schemas: await publishedSchemas(),
      };
    },
    failure: failures.plan,
  };
}

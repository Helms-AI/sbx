import { reporting } from './result.ts';
import type { Action } from './dispatch.ts';
import { failures, text } from './options.ts';
import type { CreatedMachine, DamagedMachine, Machine } from '../machines/template.ts';

export type MachineReport = { readonly version: 1 } & (
  { readonly created: CreatedMachine } | { readonly machines: readonly (Machine | DamagedMachine)[] } | { readonly removed: string });

const store = '[--machine-store <directory>]';

export const machineCommands: Action[] = [reporting({
  type: 'machine',
  usage: [
    `machine create <name> --image <repository>@sha256:<digest> [--files <directory>] ${store}`,
    `machine ls ${store}`, `machine remove <name> ${store} [--run-store <directory>]`,
  ],
  options: { image: text, files: text, 'machine-store': text, 'run-store': text },
  positionals: { min: 1, max: 2 },
  actions: ['create', 'ls', 'remove'],
  validate: ({ image, files, 'run-store': runs }, [action, name]) =>
    (action === 'ls') === (name === undefined) && (action === 'create') === (image !== undefined) &&
    (files === undefined || action === 'create') && (runs === undefined || action === 'remove'),
  async execute({ values, positionals: [action, name = ''] }): Promise<MachineReport> {
    const [{ createMachine, listMachines, removeMachine }, { defaultMachineStore, defaultRunStore }] =
      await Promise.all([import('../machines/template.ts'), import('../stores.ts')]);
    const path = values['machine-store'] ?? defaultMachineStore();
    if (action === 'create') return { version: 1, created: await createMachine({ store: path, name, image: values.image ?? '', files: values.files }) };
    if (action === 'ls') return { version: 1, machines: await listMachines(path) };
    await removeMachine({ store: path, name, runStore: values['run-store'] ?? defaultRunStore() });
    return { version: 1, removed: name };
  },
  exitCode: () => 0,
  failure: failures.plan,
})];

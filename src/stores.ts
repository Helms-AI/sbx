import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { commandName } from './branding.ts';
import { machineSettings } from './wiring/settings.ts';

export const defaultGrantStore = (): string => join(homedir(), `.${commandName}-grants`);
export const defaultMachineStore = (): string => join(homedir(), `.${commandName}-machines`);
export const defaultRunStore = (): string => join(homedir(), `.${commandName}-runs`);

// Plug-ins are machine configuration, so the store sits next to the machine settings file.
export const defaultPluginStore = (): string => join(dirname(machineSettings()), 'plugins');

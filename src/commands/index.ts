import type { Action, CommandInput } from './dispatch.ts';
import type { CommandResult } from './result.ts';
import { capabilitiesCommand } from './capabilities.ts';
import { detectCommands } from './detect.ts';
import { machineCommands } from './machine.ts';
import { planCommands } from './plan.ts';
import { pluginCommands } from './plugin.ts';
import { recipeCommands } from './recipes.ts';
import { createCommandRegistry } from './registry.ts';
import { runCommands } from './run.ts';
import { spiCommands } from './spi.ts';
import { trustCommands } from './trust.ts';
import { wiringCommands } from './wiring.ts';

export { dispatch, usageText } from './dispatch.ts';
export { failures, flag, list, text } from './options.ts';
export { createCommandRegistry } from './registry.ts';

// Help lists the commands in this order.
export const builtinCommands: readonly Action[] = [
  ...planCommands, ...trustCommands, ...runCommands, ...recipeCommands, ...wiringCommands, ...detectCommands, ...pluginCommands,
  ...machineCommands, ...spiCommands, capabilitiesCommand(() => commands.list().map(({ type }) => type)),
];

const registry = createCommandRegistry<CommandInput, CommandResult>();
for (const command of builtinCommands) registry.register(command);
export const commands = registry.snapshot();

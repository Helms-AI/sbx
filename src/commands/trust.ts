import type { Action } from './dispatch.ts';
import { failures, list, text } from './options.ts';

const scope = '[--grant-store <directory>] [--tree <directory>]';
const plan = `${scope} [--compose <file>]\n      [--config <file>] [--profile <name>] [--input <name=value>]...`;

export const trustCommands: Action[] = [{
  type: 'trust',
  usage: [
    `trust review ${plan} [--linked-root <directory>]... [--exec-dir <directory>]...`,
    `trust enroll ${plan} [--linked-root <directory>]... [--exec-dir <directory>]...\n      [--approval <file|->]`,
    `trust check ${plan}`,
    `trust revoke ${scope}`,
  ],
  options: {
    'grant-store': text, 'plugin-store': text, tree: text, compose: text, config: text, profile: text, input: list,
    'linked-root': list, 'exec-dir': list, approval: text,
  },
  positionals: { min: 1 },
  actions: ['review', 'enroll', 'check', 'revoke'],
  // Only a review names linked roots and executable directories. A revocation selects a checkout
  // family by tree alone.
  validate: (values, [action]) => (values.approval === undefined || action === 'enroll') &&
    (['review', 'enroll'].includes(action ?? '') || !(values['linked-root'] || values['exec-dir'])) &&
    !(action === 'revoke' && (values.compose || values.config || values.profile || values.input || values['plugin-store'])),
  async execute({ values, positionals: [action], launcher }) {
    const { trustCommand } = await import('../trust/cli.ts');
    if (action !== 'review' && action !== 'check' && action !== 'enroll' && action !== 'revoke') {
      throw new TypeError('Expected a trust action.');
    }
    return trustCommand(action, values, launcher);
  },
  failure: failures.trust,
}, {
  type: 'approver',
  usage: [
    'approver add <name> --key <public-key-file> [--grant-store <directory>]',
    'approver ls [--grant-store <directory>]',
    'approver remove <fingerprint> [--grant-store <directory>]',
  ],
  options: { 'grant-store': text, key: text },
  actions: ['add', 'ls', 'remove'],
  positionals: { min: 1, max: 2 },
  validate: ({ key }, [action, subject]) => (action === 'ls') === (subject === undefined) && (action === 'add') === (key !== undefined),
  async execute({ values, positionals: [action, subject = ''] }) {
    if (action !== 'add' && action !== 'ls' && action !== 'remove') throw new TypeError('Expected an approver action.');
    return (await import('../trust/cli.ts')).approverCommand(action, subject, values);
  },
  failure: failures.trust,
}];

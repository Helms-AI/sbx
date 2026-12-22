import type { Context } from './contracts.ts';
import { join } from 'node:path';
import { RunError } from '../errors.ts';
import { outputKey } from '../output.ts';
import { configurationStillApproved } from './lifecycle.ts';

/** Where a command may run. The client starts it: the supervisor only says that it may, and where. */
export type ExecTarget =
  | { workload: string; confinement: 'container'; container: string }
  | { workload: string; confinement: 'none'; cwd: string; environment: Record<string, string>; withheld: string[] };

/** Checks the approval again and names the running service whose `outputKey` is `key`. */
export async function authorizeExec(ctx: Context, key: string): Promise<ExecTarget> {
  const { workloads, live, run, root, values, home, tmp } = ctx;
  const service = [...workloads.values()].find(({ id, origin }) => origin !== 'job' && outputKey(id) === key);
  if (!service) throw new RunError('EXEC_WORKLOAD', 'The run has no active service with that ID.');
  try {
    await configurationStillApproved(ctx);
  } catch {
    throw new RunError('EXEC_APPROVAL', 'The run plan or grant changed.');
  }
  const current = live.get(service.id);
  const unavailable = () => new RunError('EXEC_UNAVAILABLE', 'The service is not running.', { step: service.id });
  if (!current) throw unavailable();
  if (service.run === 'container') {
    if (current.id === undefined || !(await run.inspectResource('container', current.id))?.running) throw unavailable();
    return { workload: service.id, confinement: 'container', container: current.id };
  }
  if (!current.child || current.child.result || service.cwd === undefined) throw unavailable();
  const withheld = ctx.secretNames(service);
  const environment = {
    ...values.environment(service), HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, SBX_RUN_ID: run.id, ...current.settings,
  };
  return {
    workload: service.id, confinement: 'none', cwd: join(root, service.cwd), withheld,
    environment: Object.fromEntries(Object.entries(environment).filter(([name]) => !withheld.includes(name))),
  };
}

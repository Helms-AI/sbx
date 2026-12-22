import { DiscoveryError } from '../errors.ts';

type Hook = () => void | Promise<void>;
export interface Context {
  diagnostic?(message: string): void;
  after(cleanup: Hook): void;
  skip(reason: string): void;
}
type Test = (context: Context) => void | Promise<void>;
interface Options { skip?: string | boolean; timeout?: number }
interface Check { title: string; options: Options; run: Test }
export interface Suite { name: string; options: Options; before: Hook[]; after: Hook[]; checks: Check[] }
type Args<T> = [run: T] | [options: Options, run: T];
export interface Harness {
  describe(name: string, ...args: Args<() => void>): void;
  it(title: string, ...args: Args<Test>): void;
  before(hook: Hook): void;
  after(hook: Hook): void;
}
interface Report { id: string; status: 'passed' | 'failed' | 'skipped'; code?: string; message?: string }
interface RunOptions { prefix?: string }

function unpack<T>(args: Args<T>): [Options, T] {
  return args.length === 1 ? [{}, args[0]] : args;
}

/** Collect a suite once for both node:test and the installed plugin test command. */
export function declare(build: (harness: Harness) => void): Suite {
  const suite: Suite = { name: '', options: {}, before: [], after: [], checks: [] };
  build({
    describe(name, ...args) {
      const [options, run] = unpack(args);
      Object.assign(suite, { name, options });
      run();
    },
    it(title, ...args) {
      const [options, run] = unpack(args);
      suite.checks.push({ title, options, run });
    },
    before: (hook) => suite.before.push(hook),
    after: (hook) => suite.after.push(hook),
  });
  return suite;
}

function field(error: unknown, key: PropertyKey): unknown {
  return error && typeof error === 'object' ? Reflect.get(error, key) : undefined;
}
const slug = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64);
const skipped = Symbol('skipped');

/**
 * Runs a declared suite and returns one result per check: `{ id, status, code?, message? }`, where
 * status is 'passed', 'failed' or 'skipped'. A skipped check says why in `message`.
 */
export async function runSuite(suite: Suite, { prefix = 'conformance/' }: RunOptions = {}): Promise<Report[]> {
  const results: Report[] = [];
  const record = (title: string, status: Report['status'], error?: unknown) => {
    const code = field(error, 'code');
    results.push({
      id: prefix + slug(title), status,
      ...(typeof code === 'string' && { code }), ...(Boolean(error) && { message: String(field(error, 'message')).slice(0, 300) }),
    });
  };
  if (suite.options.skip) {
    for (const { title } of suite.checks) record(title, 'skipped', { message: suite.options.skip });
    return results;
  }
  let ready = true;
  try {
    for (const hook of suite.before) await hook();
  } catch (error) {
    ready = false;
    record('setup', 'failed', error);
  }
  for (const { title, options, run } of ready ? suite.checks : []) {
    if (options.skip) {
      record(title, 'skipped', { message: options.skip });
      continue;
    }
    const cleanups: Hook[] = [];
    const t: Context = {
      after: (cleanup) => cleanups.push(cleanup),
      skip: (reason) => { throw Object.assign(new Error(reason), { [skipped]: true }); },
    };
    try {
      await run(t);
      record(title, 'passed');
    } catch (error) {
      record(title, field(error, skipped) ? 'skipped' : 'failed', error);
    }
    for (const cleanup of cleanups.toReversed()) await Promise.resolve().then(cleanup).catch(() => {});
  }
  for (const hook of suite.after) {
    await Promise.resolve().then(hook).catch((error) => record('teardown', 'failed', error));
  }
  return results;
}

/** Runs one named check outside a suite, with the same result shape. */
export async function runCheck(id: string, effect: () => unknown): Promise<Report> {
  try {
    await effect();
    return { id, status: 'passed' };
  } catch (error) {
    if (!(error instanceof DiscoveryError) && field(error, 'name') !== 'AssertionError' && !field(error, 'code')) throw error;
    const value = field(error, 'code');
    const code = typeof value === 'string' && { code: value };
    return { id, status: 'failed', ...code, message: String(field(error, 'message')).slice(0, 300) };
  }
}

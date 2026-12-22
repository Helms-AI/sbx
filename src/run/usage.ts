import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

/** A value the source could not measure is `unavailable`. It is never reported as zero. */
export type Measure = number | 'unavailable';
export interface Usage {
  /**
   * CPU time used since the workload started. It never falls. For a native service it leaves out processes that
   * ended before a sample saw them.
   */
  readonly cpuSeconds: Measure;
  readonly memoryBytes: Measure;
  /** `none` when nothing limits the workload below the memory of the machine. */
  readonly memoryLimitBytes: Measure | 'none';
  readonly networkReceivedBytes: Measure;
  readonly networkSentBytes: Measure;
  readonly processes: Measure;
}
/** `sampledAt` is null when the workload was not measured. */
export interface WorkloadUsage extends Usage { readonly generation: string | null; readonly sampledAt: number | null }

const missing = 'unavailable';
export const unmeasured: Usage = Object.freeze({
  cpuSeconds: missing, memoryBytes: missing, memoryLimitBytes: missing,
  networkReceivedBytes: missing, networkSentBytes: missing, processes: missing,
});

const isAmount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isMeasure = (value: unknown): value is Measure => value === missing || isAmount(value);
const at = (value: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((node, key) =>
  (node && typeof node === 'object' && Object.hasOwn(node, key) ? Reflect.get(node, key) : undefined), value);
const amount = (value: unknown): Measure => (isAmount(value) ? value : missing);

const latest = 8.64e15; // The last moment a Date can hold.
/** Reads one workload of a supervisor's reply. Anything unexpected counts as not measured. */
export function readUsage(value: unknown): WorkloadUsage {
  const measure = (key: keyof Usage): Measure => {
    const found = at(value, key);
    return isMeasure(found) ? found : missing;
  };
  const generation = at(value, 'generation');
  const sampledAt = at(value, 'sampledAt');
  return {
    generation: typeof generation === 'string' ? generation : null,
    sampledAt: isAmount(sampledAt) && sampledAt <= latest ? sampledAt : null,
    cpuSeconds: measure('cpuSeconds'), memoryBytes: measure('memoryBytes'),
    memoryLimitBytes: at(value, 'memoryLimitBytes') === 'none' ? 'none' : measure('memoryLimitBytes'),
    networkReceivedBytes: measure('networkReceivedBytes'), networkSentBytes: measure('networkSentBytes'),
    processes: measure('processes'),
  };
}

/** Reads the statistics that Docker and Podman give for a container. `machineBytes` is the memory of the engine's machine. */
export function containerUsage(stats: unknown, machineBytes: unknown): Usage | null {
  // For a container that does not run, Docker answers with zeros and this time.
  const read = at(stats, 'read');
  if (typeof read !== 'string' || !(Date.parse(read) > 0)) return null;
  const cpu = at(stats, 'cpu_stats', 'cpu_usage', 'total_usage');
  const used = at(stats, 'memory_stats', 'usage');
  // The engine counts files it can drop at any time as memory in use. `docker stats` leaves them out, too.
  const files = at(stats, 'memory_stats', 'stats', 'inactive_file');
  const limit = at(stats, 'memory_stats', 'limit');
  const networks = at(stats, 'networks');
  const cards: unknown[] = networks && typeof networks === 'object' ? Object.values(networks) : [];
  const traffic = (key: string): Measure => {
    const values = cards.map((card) => at(card, key));
    return values.length && values.every(isAmount) ? values.reduce((sum, value) => sum + value, 0) : missing;
  };
  return {
    cpuSeconds: isAmount(cpu) ? cpu / 1e9 : missing,
    memoryBytes: isAmount(used) ? used - (isAmount(files) && files < used ? files : 0) : missing,
    memoryLimitBytes: !isAmount(limit) || limit === 0 ? missing : isAmount(machineBytes) && limit >= machineBytes ? 'none' : limit,
    networkReceivedBytes: traffic('rx_bytes'), networkSentBytes: traffic('tx_bytes'),
    processes: amount(at(stats, 'pids_stats', 'current')),
  };
}

export interface HostProcess { pid: number; group: number; cpuSeconds: number; memoryBytes: number }
export type ListProcesses = (groups: ReadonlySet<number>) => Promise<HostProcess[]>;

/** Reads `ps -o pid=,pgid=,rss=,time=`, whose time is `[[days-]hours:]minutes:seconds`. */
export function parsePs(text: string, groups: ReadonlySet<number>): HostProcess[] {
  return text.split('\n').flatMap((line) => {
    const found = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\s*$/.exec(line);
    if (!found || !groups.has(Number(found[2]))) return [];
    const [pid = 0, group = 0, kibibytes = 0, days = 0, hours = 0, minutes = 0, seconds = 0] = found.slice(1).map((part) => Number(part ?? 0));
    return [{ pid, group, memoryBytes: kibibytes * 1024, cpuSeconds: ((days * 24 + hours) * 60 + minutes) * 60 + seconds }];
  });
}

// Linux counts process times in hundredths of a second for every program, whatever the kernel uses itself.
const ticksPerSecond = 100;
/** Reads `/proc/<pid>/stat` and `status`. The command name can hold any character, so fields count from its last bracket. */
export function parseProc(pid: number, stat: string, status: string): HostProcess | undefined {
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ').map(Number);
  const [group, user, system] = [fields[2], fields[11], fields[12]];
  const resident = /^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1];
  if (!isAmount(group) || !isAmount(user) || !isAmount(system)) return undefined;
  // A process that has ended but was not collected yet has no memory.
  return { pid, group, cpuSeconds: (user + system) / ticksPerSecond, memoryBytes: Number(resident ?? 0) * 1024 };
}

async function listProc(groups: ReadonlySet<number>): Promise<HostProcess[]> {
  const pids = (await readdir('/proc')).filter((name) => /^\d+$/.test(name)).map(Number);
  const found = await Promise.all(pids.map(async (pid) => {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      const process = parseProc(pid, stat, '');
      return process && groups.has(process.group) ? parseProc(pid, stat, await readFile(`/proc/${pid}/status`, 'utf8')) : undefined;
    } catch {
      return undefined; // It ended while the list was read.
    }
  }));
  return found.filter((process) => process !== undefined);
}
const run = promisify(execFile);
async function listPs(groups: ReadonlySet<number>): Promise<HostProcess[]> {
  const { stdout } = await run('/bin/ps', ['-axo', 'pid=,pgid=,rss=,time='], { env: { LC_ALL: 'C' }, timeout: 3_000, maxBuffer: 16 * 1024 * 1024 });
  return parsePs(stdout, groups);
}
const listProcesses: ListProcesses = (groups) => (process.platform === 'linux' ? listProc(groups) : listPs(groups));

/**
 * Measures process groups of this machine. Each group is led by the guard that sbx put there, which is not
 * counted. The time of a process that has ended stays in the total of its group.
 */
export function groupMeter(list: ListProcesses = listProcesses): (groups: ReadonlySet<number>) => Promise<Map<number, Usage>> {
  const known = new Map<number, { retired: number; running: Map<number, number> }>();
  return async (groups) => {
    const processes = groups.size ? await list(groups) : [];
    for (const group of known.keys()) if (!groups.has(group)) known.delete(group);
    const usage = new Map<number, Usage>();
    for (const group of groups) {
      const members = processes.filter((process) => process.group === group && process.pid !== group);
      const { retired = 0, running = new Map<number, number>() } = known.get(group) ?? {};
      const now = new Map(members.map(({ pid, cpuSeconds }) => [pid, cpuSeconds]));
      // A lower time under the same number is another process.
      const ended = [...running].reduce((sum, [pid, seconds]) => sum + ((now.get(pid) ?? -1) < seconds ? seconds : 0), retired);
      known.set(group, { retired: ended, running: now });
      if (!members.length) continue;
      const total = (key: 'cpuSeconds' | 'memoryBytes') => members.reduce((sum, member) => sum + member[key], 0);
      usage.set(group, { ...unmeasured, cpuSeconds: ended + total('cpuSeconds'), memoryBytes: total('memoryBytes'),
        memoryLimitBytes: 'none', processes: members.length });
    }
    return usage;
  };
}

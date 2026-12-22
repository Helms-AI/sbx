import { spawn } from 'node:child_process';
import { DiscoveryError } from '../errors.ts';
import { RunError } from './errors.ts';

interface Detached { launcher: string; args: readonly string[]; write: (text: string) => void }

function parsed(text: string): object | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
}

// The supervisor's own error envelope, as an error this process reports the same way.
function reportedError(stderr: string, exitCode: number | null): Error {
  for (const line of stderr.trim().split('\n').reverse()) {
    const envelope = parsed(line);
    if (!envelope || !('error' in envelope) || !envelope.error || typeof envelope.error !== 'object') continue;
    const { error } = envelope;
    if (!('code' in error) || typeof error.code !== 'string' || !('message' in error) || typeof error.message !== 'string') continue;
    const { code, message, ...details } = error;
    return Object.assign(exitCode === 2 ? new DiscoveryError(code, message) : new RunError(code, message), details);
  }
  return new RunError('RUN_START_FAILED', 'The run stopped during startup.');
}

/**
 * Starts `up` in its own session and returns once the run is ready, leaving its supervisor behind. The
 * supervisor writes to pipes of its own, so the caller's output closes when this process ends. An
 * interrupt before the run is ready stops the start, and the supervisor cleans up first.
 */
export async function startDetached({ launcher, args, write }: Detached): Promise<void> {
  const child = spawn(process.execPath, [launcher, 'up', ...args], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const cancel = () => { child.kill('SIGTERM'); };
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr += text; });
    const ready = await new Promise<boolean>((resolve, reject) => {
      child.once('error', () => reject(new RunError('RUN_START_FAILED', 'Could not start the run supervisor.')));
      child.once('close', () => resolve(false));
      child.stdout.on('data', (text: string) => {
        stdout += text;
        if (parsed(stdout)) resolve(true);
      });
    });
    if (!ready) throw reportedError(stderr, child.exitCode);
    write(stdout.trimEnd());
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  }
}

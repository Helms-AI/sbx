/** Runs work that ends on Ctrl-C, on a request to stop, or once the reader of standard output has gone away. */
export async function untilInterrupted(work: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  process.stdout.on('error', cancel);
  try {
    await work(stop.signal);
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    process.stdout.off('error', cancel);
  }
}

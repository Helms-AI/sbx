import { open } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { request } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { RunError } from '../errors.ts';
import { field } from '../field.ts';

// Images move from Apple's store into the engine of a virtual machine as an OCI archive.

const maxJson = 1024 * 1024;
const unverified = () => new RunError('IMAGE_UNVERIFIED', 'The saved image does not hold exactly the approved variant.');

// Reads small files of a tar archive. Archives of `container image save` have plain names and sizes.
async function members(path: string, wanted: (name: string) => boolean): Promise<Map<string, unknown>> {
  const file = await open(path);
  const found = new Map<string, unknown>();
  try {
    const header = Buffer.alloc(512);
    for (let offset = 0; (await file.read(header, 0, 512, offset)).bytesRead === 512 && header[0];) {
      const text = (from: number, to: number) => header.toString('utf8', from, to).replace(/\0.*$/s, '').trim();
      const size = Number.parseInt(text(124, 136) || '0', 8);
      if (!Number.isSafeInteger(size)) throw unverified();
      const name = text(0, 100).replace(/^\.\//, '');
      if (size <= maxJson && wanted(name)) {
        const body = Buffer.alloc(size);
        await file.read(body, 0, size, offset + 512);
        found.set(name, JSON.parse(body.toString('utf8')));
      }
      offset += 512 + Math.ceil(size / 512) * 512;
    }
  } catch (error) {
    throw error instanceof SyntaxError ? unverified() : error;
  } finally {
    await file.close();
  }
  return found;
}

/** The ID an engine gives this archive. The archive must hold exactly one image: the variant with `digest`. */
export async function archiveId(path: string, digest: string): Promise<string> {
  const listed = (value: unknown): unknown[] => {
    const items = field(value, 'manifests');
    return Array.isArray(items) ? items.map((item: unknown) => field(item, 'digest')) : [];
  };
  const [id, ...others] = listed((await members(path, (name) => name === 'index.json')).get('index.json'));
  if (typeof id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(id) || others.length) throw unverified();
  if (id === digest) return id;
  const blob = 'blobs/sha256/' + id.slice('sha256:'.length);
  const inner = listed((await members(path, (name) => name === blob)).get(blob));
  if (inner.length !== 1 || inner[0] !== digest) throw unverified();
  return id;
}

/** Sends an archive to the engine. The engine checks every digest in it. */
export async function loadArchive(socketPath: string, path: string, signal: AbortSignal): Promise<void> {
  const failed = () => new RunError('IMAGE_LOAD', 'The virtual machine could not take the image. It may be out of space.');
  const answered = Promise.withResolvers<void>();
  const upload = request({ socketPath, path: '/v1.48/images/load?quiet=1', method: 'POST', agent: false, signal,
    headers: { 'Content-Type': 'application/x-tar' } }, (response) => {
    response.resume();
    response.once('error', () => answered.reject(failed()));
    response.once('end', () => { if (response.statusCode === 200) answered.resolve(); else answered.reject(failed()); });
  });
  upload.once('error', () => answered.reject(failed()));
  await Promise.all([pipeline(createReadStream(path), upload).catch(() => { throw failed(); }), answered.promise]);
}

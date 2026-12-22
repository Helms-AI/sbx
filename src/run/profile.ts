import { readOverlay } from '../plan/config.ts';
import { scopedTree } from './store.ts';

/** The profile whose settings choose the providers: the one named, or the default of the checkout. */
export async function selectedProfile({ profile, tree, config }: { profile?: string; tree?: string; config?: string }): Promise<string | undefined> {
  if (profile !== undefined) return profile;
  try {
    const { data } = await readOverlay(await scopedTree(tree), config, { check: false });
    const named = data && typeof data === 'object' && !Array.isArray(data) ? data['defaultProfile'] : undefined;
    return typeof named === 'string' ? named : undefined;
  } catch {
    // Compiling the plan reports what is wrong with the configuration.
    return undefined;
  }
}

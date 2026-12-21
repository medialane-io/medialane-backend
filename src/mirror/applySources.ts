import type { SourceFetch } from "./sources.js";

export interface SourceApplyDeps {
  catchUp(createdCollections: Set<string>): Promise<void>;
  saveCursor(sourceId: string, lastBlock: bigint): Promise<void>;
  onFailure(sourceId: string, err: unknown): void;
}

// Applies each fetched source on its own. A source that fails keeps its cursor where it was,
// so its range is read again on its next turn, and the sources after it still run.
// Handlers write idempotently, so reading a range twice is safe.
export async function applySources(
  fetches: SourceFetch[],
  affectedContracts: Set<string>,
  deps: SourceApplyDeps,
): Promise<string[]> {
  const failed: string[] = [];
  for (const { source, events, cursorTo } of fetches) {
    if (!source.apply) continue;
    try {
      const createdCollections = new Set<string>();
      await source.apply(events, { affectedContracts, createdCollections });
      await deps.catchUp(createdCollections);
      if (cursorTo != null) await deps.saveCursor(source.id, BigInt(cursorTo));
    } catch (err) {
      deps.onFailure(source.id, err);
      failed.push(source.id);
    }
  }
  return failed;
}

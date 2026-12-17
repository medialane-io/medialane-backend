import { Hono } from "hono";
import type { ProviderInterface } from "starknet";
import { getCreatorCoinGuarantees, popClaimInfo, readAssetArrival, readAssetOrigin, readDrop, type AssetOrigin, type OriginProvider } from "@medialane/sdk/starknet";
import { createProvider, normalizeAddress } from "../../utils/starknet.js";
import type { AppEnv } from "../../types/hono.js";

const ORIGINS_MAX = 20;
const TOKEN_ID = /^\d+$/;
const ADDRESS = /^0x[0-9a-fA-F]{1,64}$/;
const ID_PAIR = /^0x[0-9a-fA-F]{1,64}:\d+$/;

/**
 * An origin is kept for a day only when it is complete and cannot change: a ticket or club's owner() can be
 * transferred, and a missing origin or creator may be a read that failed for now.
 */
const settled = (origin: AssetOrigin | null) =>
  origin !== null && origin.family !== "ticket" && origin.family !== "membership" && (origin.family === "external" || origin.creator !== null);

function originCache(origins: ReadonlyArray<AssetOrigin | null>, withHolder: boolean): string {
  if (withHolder) return "private, max-age=60";
  return origins.every(settled) ? "public, max-age=86400" : "public, max-age=60";
}

/** One request's chain reads: a class hash or view asked for twice (tokens of one collection) is read once. */
function readOnce(provider: OriginProvider): OriginProvider {
  const seen = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, read: () => Promise<T>): Promise<T> => {
    if (!seen.has(key)) seen.set(key, read());
    return seen.get(key) as Promise<T>;
  };
  return {
    getClassHashAt: ((address: string) => once(`class:${address}`, () => provider.getClassHashAt(address))) as OriginProvider["getClassHashAt"],
    callContract: ((call: Parameters<OriginProvider["callContract"]>[0]) =>
      once(`call:${JSON.stringify(call)}`, () => provider.callContract(call))) as OriginProvider["callContract"],
    getEvents: ((filter: Parameters<OriginProvider["getEvents"]>[0]) => provider.getEvents(filter)) as OriginProvider["getEvents"],
    getBlockWithTxHashes: ((block: Parameters<OriginProvider["getBlockWithTxHashes"]>[0]) =>
      provider.getBlockWithTxHashes(block)) as OriginProvider["getBlockWithTxHashes"],
  };
}

export function createChainReadRoutes(provider: () => ProviderInterface = () => createProvider() as never): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/coins/:contract/guarantees", async (c) => {
    const contract = normalizeAddress("STARKNET", c.req.param("contract"));
    try {
      return c.json({ data: await getCreatorCoinGuarantees(contract, provider()) });
    } catch {
      return c.json({ data: null });
    }
  });

  app.get("/pop/:collection/claim-info", async (c) => {
    const collection = normalizeAddress("STARKNET", c.req.param("collection"));
    try {
      return c.json({ data: await popClaimInfo(provider(), collection) });
    } catch {
      return c.json({ data: null });
    }
  });

  app.get("/drops/:contract/state", async (c) => {
    const contract = normalizeAddress("STARKNET", c.req.param("contract"));
    try {
      const drop = await readDrop(provider(), contract);
      return c.json({
        data: {
          ...drop,
          price: drop.price.toString(),
          maxPerWallet: drop.maxPerWallet.toString(),
          maxSupply: drop.maxSupply.toString(),
          totalMinted: drop.totalMinted.toString(),
        },
      });
    } catch {
      return c.json({ data: null });
    }
  });

  app.get("/assets/origins", async (c) => {
    const ids = (c.req.query("ids") ?? "").split(",").filter(Boolean);
    if (ids.length === 0 || ids.length > ORIGINS_MAX || !ids.every((id) => ID_PAIR.test(id))) {
      return c.json({ error: `ids must be 1 to ${ORIGINS_MAX} contract:tokenId pairs` }, 400);
    }
    const chain = readOnce(provider());
    const origins = await Promise.all(
      ids.map((pair) => {
        const [contract, tokenId] = pair.split(":") as [string, string];
        return readAssetOrigin(chain, contract, tokenId).catch(() => null);
      }),
    );
    c.header("Cache-Control", originCache(origins, false));
    return c.json({ data: origins });
  });

  app.get("/assets/:contract/:tokenId/origin", async (c) => {
    const tokenId = c.req.param("tokenId");
    const holderParam = c.req.query("holder");
    if (!TOKEN_ID.test(tokenId)) return c.json({ error: "tokenId must be a number" }, 400);
    if (!ADDRESS.test(c.req.param("contract")) || (holderParam && !ADDRESS.test(holderParam))) {
      return c.json({ error: "contract and holder must be addresses" }, 400);
    }
    const contract = normalizeAddress("STARKNET", c.req.param("contract"));
    const holder = holderParam ? normalizeAddress("STARKNET", holderParam) : null;
    try {
      const chain = readOnce(provider());
      const [origin, arrival] = await Promise.all([
        readAssetOrigin(chain, contract, tokenId),
        holder ? readAssetArrival(chain, contract, tokenId, holder) : Promise.resolve(null),
      ]);
      c.header("Cache-Control", originCache([origin], holder !== null));
      return c.json({ data: { origin, arrival } });
    } catch {
      c.header("Cache-Control", "no-store");
      return c.json({ data: null });
    }
  });

  return app;
}

export default createChainReadRoutes();

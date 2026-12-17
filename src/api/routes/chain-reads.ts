import { Hono } from "hono";
import type { ProviderInterface } from "starknet";
import { getCreatorCoinGuarantees, popClaimInfo, readAssetArrival, readAssetOrigin, readDrop, type AssetOrigin } from "@medialane/sdk/starknet";
import { createProvider, normalizeAddress } from "../../utils/starknet.js";
import type { AppEnv } from "../../types/hono.js";

const ORIGINS_MAX = 20;
const TOKEN_ID = /^\d+$/;
const ADDRESS = /^0x[0-9a-fA-F]{1,64}$/;
const ID_PAIR = /^0x[0-9a-fA-F]{1,64}:\d+$/;

/** Origin fields that can change after mint: a ticket or club's owner(). Everything else is fixed once minted. */
const changes = (origin: AssetOrigin | null) => origin?.family === "ticket" || origin?.family === "membership";

function originCache(origins: ReadonlyArray<AssetOrigin | null>, withHolder: boolean): string {
  if (withHolder) return "private, max-age=60";
  return origins.some(changes) ? "public, max-age=60" : "public, max-age=86400";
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
    const origins = await Promise.all(
      ids.map((pair) => {
        const [contract, tokenId] = pair.split(":") as [string, string];
        return readAssetOrigin(provider(), contract, tokenId).catch(() => null);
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
      const [origin, arrival] = await Promise.all([
        readAssetOrigin(provider(), contract, tokenId),
        holder ? readAssetArrival(provider(), contract, tokenId, holder) : Promise.resolve(null),
      ]);
      c.header("Cache-Control", originCache([origin], holder !== null));
      return c.json({ data: { origin, arrival } });
    } catch {
      return c.json({ data: null });
    }
  });

  return app;
}

export default createChainReadRoutes();

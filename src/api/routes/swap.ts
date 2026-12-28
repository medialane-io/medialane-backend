import { Hono } from "hono";
import { stringifyBigInts } from "@medialane/sdk";
import { avnu, bestQuote, NoSwapRouteError, resolveSwapAmount, resolveSwapToken, swapCallsFor, type SwapDeps } from "../../orchestrator/intent/swap.js";
import type { AppEnv } from "../../types/hono.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("routes:swap");

interface SwapRequestBody {
  sellSymbol?: string;
  buySymbol?: string;
  sellTokenAddress?: string;
  buyTokenAddress?: string;
  sellAmountRaw?: string;
  buyAmountRaw?: string;
  takerAddress?: string;
}

function parseSwapRequest(body: SwapRequestBody | null) {
  if (!body) return null;
  const sellToken = resolveSwapToken({ symbol: body.sellSymbol, address: body.sellTokenAddress });
  const buyToken = resolveSwapToken({ symbol: body.buySymbol, address: body.buyTokenAddress });
  const amount = resolveSwapAmount(body);
  if (!sellToken || !buyToken || !amount) return null;
  return { sellToken, buyToken, amount };
}

export default function swap(
  deps: SwapDeps = avnu,
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.post("/quote", async (c) => {
    const body = (await c.req.json().catch(() => null)) as SwapRequestBody | null;
    const parsed = parseSwapRequest(body);
    if (!parsed) {
      return c.json(
        { error: "Unsupported currency, or exactly one of sellAmountRaw/buyAmountRaw must be given" },
        400,
      );
    }

    try {
      return c.json(stringifyBigInts({ quote: await bestQuote(parsed, body!.takerAddress, deps) }));
    } catch (err) {
      if (err instanceof NoSwapRouteError) return c.json({ error: "No swap route available for this pair" }, 502);
      log.warn({ err }, "swap quote failed");
      return c.json({ error: "Failed to fetch swap quote" }, 502);
    }
  });

  app.post("/build", async (c) => {
    const body = (await c.req.json().catch(() => null)) as SwapRequestBody | null;
    if (!body?.takerAddress) {
      return c.json({ error: "takerAddress is required" }, 400);
    }

    const parsed = parseSwapRequest(body);
    if (!parsed) {
      return c.json(
        { error: "Unsupported currency, or exactly one of sellAmountRaw/buyAmountRaw must be given" },
        400,
      );
    }

    try {
      return c.json(stringifyBigInts(await swapCallsFor(parsed, body.takerAddress, deps)));
    } catch (err) {
      if (err instanceof NoSwapRouteError) return c.json({ error: "No swap route available for this pair" }, 502);
      log.warn({ err }, "swap build failed");
      return c.json({ error: "Failed to build swap calls" }, 502);
    }
  });

  return app;
}

import { validateAndParseAddress } from "starknet";
import { getQuotes, quoteToCalls } from "@avnu/avnu-sdk";
import { getTokenBySymbol } from "@medialane/sdk";

const DEFAULT_SLIPPAGE = 0.01;

export interface SwapDeps {
  getQuotes: typeof getQuotes;
  quoteToCalls: typeof quoteToCalls;
}

export interface SwapTokenInput {
  symbol?: string;
  address?: string;
}

export function resolveSwapToken(input: SwapTokenInput): { address: string } | null {
  const hasSymbol = Boolean(input.symbol);
  const hasAddress = Boolean(input.address);
  if (hasSymbol === hasAddress) return null;

  if (hasSymbol) {
    const token = getTokenBySymbol(input.symbol!);
    return token ? { address: token.address } : null;
  }

  try {
    return { address: validateAndParseAddress(input.address!.trim()) };
  } catch {
    return null;
  }
}

export function resolveSwapAmount(input: {
  sellAmountRaw?: string;
  buyAmountRaw?: string;
}): { sellAmount: bigint } | { buyAmount: bigint } | null {
  const hasSell = Boolean(input.sellAmountRaw);
  const hasBuy = Boolean(input.buyAmountRaw);
  if (hasSell === hasBuy) return null;
  try {
    return hasSell
      ? { sellAmount: BigInt(input.sellAmountRaw!) }
      : { buyAmount: BigInt(input.buyAmountRaw!) };
  } catch {
    return null;
  }
}

export const avnu: SwapDeps = { getQuotes, quoteToCalls };

export class NoSwapRouteError extends Error {}

export interface SwapOrder {
  sellToken: { address: string };
  buyToken: { address: string };
  amount: { sellAmount: bigint } | { buyAmount: bigint };
}

export async function bestQuote(order: SwapOrder, takerAddress: string | undefined, deps: SwapDeps) {
  const quotes = await deps.getQuotes({
    sellTokenAddress: order.sellToken.address,
    buyTokenAddress: order.buyToken.address,
    ...order.amount,
    takerAddress,
  });
  const quote = quotes[0];
  if (!quote) throw new NoSwapRouteError("No swap route available for this pair");
  return quote;
}

export async function swapCallsFor(order: SwapOrder, takerAddress: string, deps: SwapDeps) {
  const quote = await bestQuote(order, takerAddress, deps);
  const built = await deps.quoteToCalls({ quoteId: quote.quoteId, slippage: DEFAULT_SLIPPAGE, takerAddress });
  return { calls: built.calls, chainId: built.chainId, quote };
}

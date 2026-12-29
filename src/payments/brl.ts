import { CREDITS_PER_USDC } from "../config/x402.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("brl-rate");

const PTAX_URL = "https://olinda.bcb.gov.br/olinda/servico/PTAX/versao/v1/odata/CotacaoDolarPeriodo(dataInicial=@i,dataFinalCotacao=@f)";
const ORDER_FEE_USD = 5;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const LOOKBACK_MS = 10 * DAY_MS;

export interface BrlRateDeps {
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
  now: () => number;
}

const ptaxDate = (ms: number): string => {
  const [year, month, day] = new Date(ms).toISOString().slice(0, 10).split("-");
  return `${month}-${day}-${year}`;
};

export function createBrlRateReader({ fetchImpl, now }: BrlRateDeps) {
  let cache: { rate: number; readAt: number } | null = null;

  async function latest(): Promise<number> {
    const query = `@i='${ptaxDate(now() - LOOKBACK_MS)}'&@f='${ptaxDate(now())}'&$top=1&$orderby=dataHoraCotacao%20desc&$format=json`;
    const res = await fetchImpl(`${PTAX_URL}?${query}`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`PTAX answered ${res.status}`);
    const rate = ((await res.json()) as { value?: { cotacaoVenda?: unknown }[] }).value?.[0]?.cotacaoVenda;
    if (typeof rate !== "number" || rate <= 0) throw new Error("PTAX answered without a rate");
    return rate;
  }

  return async function readBrlRate(): Promise<number | null> {
    if (cache && now() - cache.readAt < HOUR_MS) return cache.rate;
    try {
      cache = { rate: await latest(), readAt: now() };
      return cache.rate;
    } catch (err) {
      log.error({ err }, "BRL rate unavailable");
      return cache && now() - cache.readAt < DAY_MS ? cache.rate : null;
    }
  };
}

export const readBrlRate = createBrlRateReader({ fetchImpl: fetch, now: Date.now });

export interface BrlPrice {
  centavosPerCredit: number;
  feeCentavos: number;
}

export const brlPrice = (brlRate: number): BrlPrice => ({
  centavosPerCredit: brlRate * (100 / CREDITS_PER_USDC),
  feeCentavos: Math.round(ORDER_FEE_USD * brlRate * 100),
});

export function centavosForCredits(credits: number, brlRate: number): number {
  const { centavosPerCredit, feeCentavos } = brlPrice(brlRate);
  return Math.round(credits * centavosPerCredit) + feeCentavos;
}

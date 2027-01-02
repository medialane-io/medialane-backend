import { num } from "starknet";
import prisma from "../db/client.js";
import { env } from "../config/env.js";
import { normalizeAddress } from "../utils/starknet.js";
import { pollContractEvents } from "./poller.js";
import { loadSourceCursor } from "./cursor.js";
import { applyEvents, prepareOwnership } from "./apply.js";
import { mapWithConcurrency } from "../utils/retry.js";
import {
  STARKNET_MARKETPLACE_721_CONTRACT,
  STARKNET_MARKETPLACE_1155_CONTRACT,
  STARKNET_COLLECTION_721_CONTRACT,
  STARKNET_DATA_TOKENIZATION_721_CONTRACT,
  STARKNET_COLLECTION_1155_CONTRACT,
  STARKNET_POP_FACTORY_CONTRACT,
  STARKNET_DROP_FACTORY_CONTRACT,
  STARKNET_CREATOR_COIN_FACTORY_CONTRACT,
  STARKNET_NFTCOMMENTS_CONTRACT,
  STARKNET_IP_TICKETS_FACTORY_CONTRACT,
  STARKNET_IP_CLUB_FACTORY_CONTRACT,
  STARKNET_IP_SPONSORSHIP_CONTRACT,
  STARKNET_PASSPORT_FACTORY_CONTRACT,
  PASSPORT_FACTORY_START_BLOCK,
  PASSPORT_CREATED_SELECTOR,
  PASSPORT_STAMP_ADDED_SELECTOR,
  ORDER_CREATED_SELECTOR,
  ORDER_FULFILLED_SELECTOR,
  ORDER_CANCELLED_SELECTOR,
  COUNTER_INCREMENTED_SELECTOR,
  TRANSFER_SELECTOR,
  TRANSFER_SINGLE_SELECTOR,
  TRANSFER_BATCH_SELECTOR,
  COLLECTION_CREATED_SELECTOR,
  COLLECTION_OWNERSHIP_TRANSFERRED_SELECTOR,
  TOKEN_ARCHIVED_SELECTOR,
  TOKEN_ARCHIVED_BATCH_SELECTOR,
  OWNERSHIP_TRANSFERRED_SELECTOR,
  COLLECTION_DEPLOYED_SELECTOR,
  CLUB_DEPLOYED_SELECTOR,
  COMMENT_ADDED_SELECTOR,
  POP_FACTORY_START_BLOCK,
  DROP_FACTORY_START_BLOCK,
  DROP_CREATED_SELECTOR,
  DROP_COLLECTION_SELECTORS,
  CREATOR_COIN_CREATED_SELECTOR,
  OFFER_CREATED_SELECTOR,
  OFFER_STATUS_UPDATED_SELECTOR,
  BID_PLACED_SELECTOR,
  BID_RETRACTED_SELECTOR,
  SPONSORSHIP_ACCEPTED_SELECTOR,
  PROPOSAL_CREATED_SELECTOR,
  PROPOSAL_CLOSED_SELECTOR,
  PROPOSAL_ACCEPTED_SELECTOR,
  LICENSE_MINTED_SELECTOR,
} from "../config/constants.js";
import { handleCommentAdded } from "./handlers/commentAdded.js";
import { handlePopCollectionCreated } from "./handlers/popFactory.js";
import { handleDropCreated } from "./handlers/dropFactory.js";
import { applyDropEvents, catchUpDropEvents } from "./handlers/dropCollection.js";
import { applyStampsAdded, catchUpStamps, handlePassportCreated } from "./handlers/passport.js";
import { handleCreatorCoinCreated } from "./handlers/creatorCoinFactory.js";
import { handleIP1155CollectionDeployed, handleIPClubDeployed, handleIPTicketsCollectionDeployed } from "./handlers/erc1155Factories.js";
import { applySponsorship } from "./handlers/sponsorship.js";
import { applyTreasuryDeposits } from "./handlers/treasuryDeposit.js";
import { applyOwnershipChanges } from "./handlers/collectionOwner.js";
import { applyTokensArchived } from "./handlers/tokenArchived.js";
import { acceptedTokens } from "../payments/token-value.js";
import { x402Config } from "../config/x402.js";
import type { Chain, Prisma } from "@prisma/client";
import type { RawStarknetEvent } from "../types/starknet.js";

export interface SourceContext {

  affectedContracts: Set<string>;
  createdCollections: Set<string>;
}

export interface EventSource {
  id: string;
  scope:
    | { kind: "contract"; address: string | undefined }
    | { kind: "collections"; service?: string; services?: string[]; excludeServices?: string[] };
  selectors: string[];

  keyFilters?: string[][];

  startBlock?: number;

  cadenceMs?: number;

  apply?: (events: RawStarknetEvent[], ctx: SourceContext) => Promise<void>;
}

export interface SourceFetch {
  source: EventSource;
  events: RawStarknetEvent[];

  cursorTo: number | null;
}

const hex = (selector: string) => num.toHex(selector);

const COLLECTION_POLL_CONCURRENCY = 8;

const EVERY_TICK = 0;

const TRANSFER_SELECTORS = [
  hex(TRANSFER_SELECTOR),
  hex(TRANSFER_SINGLE_SELECTOR),
  hex(TRANSFER_BATCH_SELECTOR),
];

const COLLECTION_EVENT_SELECTORS = [...TRANSFER_SELECTORS, hex(OWNERSHIP_TRANSFERRED_SELECTOR)];

const MARKETPLACE_SELECTORS = [
  hex(ORDER_CREATED_SELECTOR),
  hex(ORDER_FULFILLED_SELECTOR),
  hex(ORDER_CANCELLED_SELECTOR),
  hex(COUNTER_INCREMENTED_SELECTOR),
];

export const CORE_MARKETPLACE_721 = "marketplace-721";
export const CORE_MARKETPLACE_1155 = "marketplace-1155";
export const CORE_FACTORY_MIP721 = "factory:mip-erc721";
export const CORE_FACTORY_DATA_TOKENIZATION = "factory:data-tokenization-erc721";
export const CORE_TRANSFERS = "transfers";

const TRANSFER_SCAN_INTERVAL_MS = 30 * 60 * 1000;

async function applyComments(events: RawStarknetEvent[]): Promise<void> {
  const txCounters: Record<string, number> = {};
  for (const event of events) {
    const txHash = event.transaction_hash ?? "";
    const logIndex = txCounters[txHash] ?? 0;
    txCounters[txHash] = logIndex + 1;
    await handleCommentAdded(event, txHash, logIndex);
  }
}

// A factory source: each event creates one contract, which the handler returns once it is stored.
function factorySource(
  handle: (event: RawStarknetEvent) => Promise<string | null>,
  opts: { collection: boolean; afterCreate?: (collection: string, event: RawStarknetEvent) => Promise<void> } = { collection: true },
) {
  return async (events: RawStarknetEvent[], ctx: SourceContext): Promise<void> => {
    for (const event of events) {
      const created = await handle(event);
      if (!created) continue;
      ctx.affectedContracts.add(created);
      if (opts.collection) ctx.createdCollections.add(created);
      await opts.afterCreate?.(created, event);
    }
  };
}

const applyPopFactory = factorySource(handlePopCollectionCreated);
const applyDropFactory = factorySource(handleDropCreated, {
  collection: true,
  afterCreate: (collection, event) => catchUpDropEvents(collection, event.block_number),
});
const applyPassportFactory = factorySource(handlePassportCreated, {
  collection: true,
  afterCreate: (passport, event) => catchUpStamps(passport, event.block_number),
});
const applyIp1155Factory = factorySource(handleIP1155CollectionDeployed);
const applyIpTicketsFactory = factorySource(handleIPTicketsCollectionDeployed);
const applyIpClubFactory = factorySource(handleIPClubDeployed);
const applyCreatorCoinFactory = factorySource(handleCreatorCoinCreated, { collection: false });

const TREASURY_DEPOSITS_START_BLOCK = 14677219;

const TREASURY_DEPOSIT_SOURCES: EventSource[] = x402Config.treasury
  ? acceptedTokens().map((token) => ({
      id: `deposit:${token.symbol.toLowerCase()}`,
      scope: { kind: "contract" as const, address: token.address },
      selectors: [hex(TRANSFER_SELECTOR)],
      keyFilters: [[], [normalizeAddress("STARKNET", x402Config.treasury!)]],
      startBlock: TREASURY_DEPOSITS_START_BLOCK,
      cadenceMs: env.LAUNCHPAD_POLL_INTERVAL_MS,
      apply: applyTreasuryDeposits,
    }))
  : [];

export const EVENT_SOURCES: EventSource[] = [
  { id: CORE_MARKETPLACE_721, scope: { kind: "contract", address: STARKNET_MARKETPLACE_721_CONTRACT }, selectors: MARKETPLACE_SELECTORS },
  { id: CORE_MARKETPLACE_1155, scope: { kind: "contract", address: STARKNET_MARKETPLACE_1155_CONTRACT }, selectors: MARKETPLACE_SELECTORS },
  { id: CORE_FACTORY_MIP721, scope: { kind: "contract", address: STARKNET_COLLECTION_721_CONTRACT }, selectors: [hex(COLLECTION_CREATED_SELECTOR)] },
  { id: CORE_FACTORY_DATA_TOKENIZATION, scope: { kind: "contract", address: STARKNET_DATA_TOKENIZATION_721_CONTRACT }, selectors: [hex(COLLECTION_CREATED_SELECTOR)] },

  { id: "owner:mip-erc721", scope: { kind: "contract", address: STARKNET_COLLECTION_721_CONTRACT }, selectors: [hex(COLLECTION_OWNERSHIP_TRANSFERRED_SELECTOR)], cadenceMs: env.LAUNCHPAD_POLL_INTERVAL_MS, startBlock: env.INDEXER_START_BLOCK, apply: applyOwnershipChanges },
  { id: "owner:data-tokenization-erc721", scope: { kind: "contract", address: STARKNET_DATA_TOKENIZATION_721_CONTRACT }, selectors: [hex(COLLECTION_OWNERSHIP_TRANSFERRED_SELECTOR)], cadenceMs: env.LAUNCHPAD_POLL_INTERVAL_MS, startBlock: env.INDEXER_START_BLOCK, apply: applyOwnershipChanges },

  { id: "archive:mip-erc721", scope: { kind: "contract", address: STARKNET_COLLECTION_721_CONTRACT }, selectors: [hex(TOKEN_ARCHIVED_SELECTOR), hex(TOKEN_ARCHIVED_BATCH_SELECTOR)], cadenceMs: env.LAUNCHPAD_POLL_INTERVAL_MS, startBlock: env.INDEXER_START_BLOCK, apply: applyTokensArchived },
  { id: "archive:data-tokenization-erc721", scope: { kind: "contract", address: STARKNET_DATA_TOKENIZATION_721_CONTRACT }, selectors: [hex(TOKEN_ARCHIVED_SELECTOR), hex(TOKEN_ARCHIVED_BATCH_SELECTOR)], cadenceMs: env.LAUNCHPAD_POLL_INTERVAL_MS, startBlock: env.INDEXER_START_BLOCK, apply: applyTokensArchived },

  { id: CORE_TRANSFERS, scope: { kind: "collections" }, selectors: COLLECTION_EVENT_SELECTORS, cadenceMs: TRANSFER_SCAN_INTERVAL_MS },
  { id: "comments", scope: { kind: "contract", address: STARKNET_NFTCOMMENTS_CONTRACT }, selectors: [hex(COMMENT_ADDED_SELECTOR)], cadenceMs: EVERY_TICK, apply: applyComments },

  ...TREASURY_DEPOSIT_SOURCES,

  { id: "factory:pop", scope: { kind: "contract", address: STARKNET_POP_FACTORY_CONTRACT }, selectors: [hex(COLLECTION_CREATED_SELECTOR)], cadenceMs: env.LAUNCHPAD_POLL_INTERVAL_MS, startBlock: POP_FACTORY_START_BLOCK, apply: applyPopFactory },
  { id: "factory:drop", scope: { kind: "contract", address: STARKNET_DROP_FACTORY_CONTRACT }, selectors: [hex(DROP_CREATED_SELECTOR)], cadenceMs: env.LAUNCHPAD_POLL_INTERVAL_MS, startBlock: DROP_FACTORY_START_BLOCK, apply: applyDropFactory },
  { id: "factory:passport", scope: { kind: "contract", address: STARKNET_PASSPORT_FACTORY_CONTRACT }, selectors: [hex(PASSPORT_CREATED_SELECTOR)], cadenceMs: env.LAUNCHPAD_POLL_INTERVAL_MS, startBlock: PASSPORT_FACTORY_START_BLOCK, apply: applyPassportFactory },
  { id: "factory:mip-erc1155", scope: { kind: "contract", address: STARKNET_COLLECTION_1155_CONTRACT }, selectors: [hex(COLLECTION_DEPLOYED_SELECTOR)], cadenceMs: env.LAUNCHPAD_POLL_INTERVAL_MS, apply: applyIp1155Factory },
  { id: "factory:ip-tickets", scope: { kind: "contract", address: STARKNET_IP_TICKETS_FACTORY_CONTRACT }, selectors: [hex(COLLECTION_DEPLOYED_SELECTOR)], cadenceMs: env.LAUNCHPAD_POLL_INTERVAL_MS, apply: applyIpTicketsFactory },
  { id: "factory:ip-club", scope: { kind: "contract", address: STARKNET_IP_CLUB_FACTORY_CONTRACT }, selectors: [hex(CLUB_DEPLOYED_SELECTOR)], cadenceMs: env.LAUNCHPAD_POLL_INTERVAL_MS, apply: applyIpClubFactory },
  {
    id: "ip-sponsorship",
    scope: { kind: "contract", address: STARKNET_IP_SPONSORSHIP_CONTRACT },
    selectors: [
      hex(OFFER_CREATED_SELECTOR), hex(OFFER_STATUS_UPDATED_SELECTOR), hex(BID_PLACED_SELECTOR),
      hex(BID_RETRACTED_SELECTOR), hex(SPONSORSHIP_ACCEPTED_SELECTOR), hex(PROPOSAL_CREATED_SELECTOR),
      hex(PROPOSAL_CLOSED_SELECTOR), hex(PROPOSAL_ACCEPTED_SELECTOR), hex(LICENSE_MINTED_SELECTOR),
    ],
    cadenceMs: env.LAUNCHPAD_POLL_INTERVAL_MS,
    apply: applySponsorship,
  },
  { id: "factory:creator-coin", scope: { kind: "contract", address: STARKNET_CREATOR_COIN_FACTORY_CONTRACT }, selectors: [hex(CREATOR_COIN_CREATED_SELECTOR)], cadenceMs: env.CREATOR_COIN_POLL_INTERVAL_MS, apply: applyCreatorCoinFactory },
  { id: "drop:events", scope: { kind: "collections", service: "drop-collection" }, selectors: DROP_COLLECTION_SELECTORS.map(hex), cadenceMs: env.TRANSFER_POLL_INTERVAL_MS, startBlock: DROP_FACTORY_START_BLOCK, apply: (events) => applyDropEvents(events) },
  { id: "passport:stamps", scope: { kind: "collections", service: "nft-passport" }, selectors: [hex(PASSPORT_STAMP_ADDED_SELECTOR)], cadenceMs: env.TRANSFER_POLL_INTERVAL_MS, startBlock: PASSPORT_FACTORY_START_BLOCK, apply: applyStampsAdded },
];

export function collectionScopeWhere(
  scope: { kind: "collections"; service?: string; services?: string[]; excludeServices?: string[] },
  chain: Chain,
  toBlock: number,
): Prisma.CollectionWhereInput {
  const where: Prisma.CollectionWhereInput = { chain, startBlock: { lte: BigInt(toBlock) } };
  if (scope.excludeServices?.length) return { ...where, service: { notIn: scope.excludeServices } };
  if (scope.services?.length) return { ...where, service: { in: scope.services } };
  if (scope.service) return { ...where, service: scope.service };
  return where;
}

export function isDue(cadenceMs: number | undefined, lastPollTime: number | undefined, now: number): boolean {
  if (cadenceMs === undefined) return true;
  if (lastPollTime === undefined) return true;
  return now - lastPollTime >= cadenceMs;
}

export function sourceFromBlock(
  lastBlock: bigint | null,
  mainFromBlock: number,
  startBlock?: number,
): number {
  if (lastBlock != null) return Number(lastBlock) + 1;
  return startBlock ?? mainFromBlock;
}

const _lastPollTime = new Map<string, number>();

const SOURCE_CONCURRENCY = 4;

export async function fetchDueSources(params: {
  chain: Chain;
  fromBlock: number;
  toBlock: number;
  now: number;
  sources?: EventSource[];
}): Promise<SourceFetch[]> {
  const { chain, fromBlock, toBlock, now, sources = EVENT_SOURCES } = params;
  const due = sources.filter(
    (s) => !(s.scope.kind === "contract" && !s.scope.address) && isDue(s.cadenceMs, _lastPollTime.get(s.id), now),
  );
  return mapWithConcurrency(due, SOURCE_CONCURRENCY, (source) => fetchSource(source, chain, fromBlock, toBlock, now));
}

async function fetchSource(
  source: EventSource,
  chain: Chain,
  fromBlock: number,
  toBlock: number,
  now: number,
): Promise<SourceFetch> {
  let from = fromBlock;
  let cursorTo: number | null = null;
  if (source.cadenceMs !== undefined) {
    from = sourceFromBlock(await loadSourceCursor(chain, source.id), fromBlock, source.startBlock);
    cursorTo = toBlock;
    _lastPollTime.set(source.id, now);
  }

  let events: RawStarknetEvent[] = [];
  if (from <= toBlock) {
    if (source.scope.kind === "contract") {
      events = await pollContractEvents({
        address: source.scope.address!,
        fromBlock: from,
        toBlock,
        keys: [source.selectors, ...(source.keyFilters ?? [])],
      });
    } else {
      const collections = await prisma.collection.findMany({
        where: collectionScopeWhere(source.scope, chain, toBlock),
        select: { contractAddress: true },
      });
      events = (
        await mapWithConcurrency(collections, COLLECTION_POLL_CONCURRENCY, (c) =>
          pollContractEvents({ address: c.contractAddress, fromBlock: from, toBlock, keys: [source.selectors] })
        )
      ).flat();
    }
  }

  return { source, events, cursorTo };
}

export interface TransferCatchUpDeps {
  collection(address: string): Promise<{ startBlock: bigint } | null>;
  cursor(sourceId: string): Promise<bigint | null>;
  poll(p: { address: string; fromBlock: number; toBlock: number; keys: string[][] }): Promise<RawStarknetEvent[]>;
  apply(events: RawStarknetEvent[]): Promise<void>;
}

const chainTransferCatchUp = (chain: "STARKNET"): TransferCatchUpDeps => ({
  collection: (address) =>
    prisma.collection.findUnique({
      where: { chain_contractAddress: { chain, contractAddress: address } },
      select: { startBlock: true },
    }),
  cursor: (sourceId) => loadSourceCursor(chain, sourceId),
  poll: (p) => pollContractEvents(p),
  apply: async (events) => {
    const ownership = await prepareOwnership(events);
    await prisma.$transaction((tx) => applyEvents(events, tx, chain, ownership), { timeout: 60000 });
  },
});

const CATCH_UP_BATCH = 200;

export async function catchUpCollectionTransfers(
  collections: Iterable<string>,
  deps: TransferCatchUpDeps = chainTransferCatchUp("STARKNET"),
): Promise<void> {
  for (const address of collections) {
    const collection = await deps.collection(address);
    if (!collection) continue;
    const cursor = await deps.cursor(CORE_TRANSFERS);
    if (cursor == null || collection.startBlock > cursor) continue;
    const events = await deps.poll({
      address,
      fromBlock: Number(collection.startBlock),
      toBlock: Number(cursor),
      keys: [TRANSFER_SELECTORS],
    });
    let start = 0;
    while (start < events.length) {
      let end = Math.min(start + CATCH_UP_BATCH, events.length);
      while (end < events.length && events[end]!.transaction_hash === events[end - 1]!.transaction_hash) end++;
      await deps.apply(events.slice(start, end));
      start = end;
    }
  }
}

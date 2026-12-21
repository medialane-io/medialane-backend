import {
  STARKNET_MARKETPLACE_721_CONTRACT,
  STARKNET_MARKETPLACE_1155_CONTRACT,
  STARKNET_COLLECTION_721_CONTRACT,
  STARKNET_DATA_TOKENIZATION_721_CONTRACT,
  STARKNET_COLLECTION_1155_CONTRACT,
  STARKNET_NFTCOMMENTS_CONTRACT,
  STARKNET_POP_FACTORY_CONTRACT,
  STARKNET_DROP_FACTORY_CONTRACT,
  STARKNET_CREATOR_COIN_FACTORY_CONTRACT,
  START_BLOCK,
  POP_FACTORY_START_BLOCK,
  DROP_FACTORY_START_BLOCK,
} from "../config/constants.js";
import { env } from "../config/env.js";
import { pollContractEvents, getLatestBlock } from "../mirror/poller.js";
import { fetchOrderDetails721, fetchOrderDetails1155 } from "../mirror/handlers/orderCreated.js";
import { getBlockTimestamp } from "../utils/blockTimestamp.js";
import { mapWithConcurrency } from "../utils/retry.js";
import { createLogger } from "../utils/logger.js";
import type { RawStarknetEvent } from "../types/starknet.js";
import {
  SELECTOR,
  registryActions,
  erc1155FactoryEvent,
  popFactoryEvent,
  dropFactoryEvent,
  erc1155MintActions,
  popClaimActions,
  dropClaimActions,
  commentActions,
  coinActions,
  marketplace721,
  marketplace1155,
  type CreatedCollection,
  type Marketplace,
  type OrderKind,
  type RewardAction,
} from "./actions.js";

// Reads every XP-earning action from Medialane's own contracts on-chain. Nothing here reads the backend's tables.

const log = createLogger("rewards:chain");

// A monthly job: requests go a few at a time to stay light on the RPC.
const CONCURRENCY = 4;

const events = (address: string, fromBlock: number, toBlock: number, selectors: string[], keys: string[][] = []) =>
  pollContractEvents({ address, fromBlock, toBlock, keys: [selectors, ...keys] });

async function collectionActions(
  factory: { address: string; fromBlock: number; selectors: string[]; read: (e: RawStarknetEvent) => CreatedCollection },
  collection: { selectors: string[]; keys?: string[][]; read: (e: RawStarknetEvent) => RewardAction[] },
  toBlock: number,
): Promise<RewardAction[]> {
  const created = (await events(factory.address, factory.fromBlock, toBlock, factory.selectors)).map((e) => ({
    ...factory.read(e),
    fromBlock: Number(e.block_number),
  }));
  const fromCollections = await mapWithConcurrency(created, CONCURRENCY, async ({ collection: address, fromBlock }) =>
    address ? (await events(address, fromBlock, toBlock, collection.selectors, collection.keys)).flatMap(collection.read) : [],
  );
  return [...created.flatMap((c) => c.actions), ...fromCollections.flat()];
}

async function marketplaceActions(address: string, market: Marketplace, fetchDetails: typeof fetchOrderDetails721, toBlock: number) {
  const orderEvents = await events(address, START_BLOCK, toBlock, [SELECTOR.OrderCreated, SELECTOR.OrderFulfilled]);
  const hashes = [...new Set(orderEvents.map(market.orderHash).filter((h): h is string => h !== null))];
  const kinds = new Map<string, OrderKind | null>(
    await mapWithConcurrency(hashes, CONCURRENCY, async (hash) => {
      const { offerItemType } = await fetchDetails(hash);
      const kind: OrderKind | null =
        offerItemType === "ERC721" || offerItemType === "ERC1155" ? "listing" : offerItemType === "ERC20" ? "offer" : null;
      return [hash, kind] as const;
    }),
  );
  return orderEvents.flatMap((e) => market.actions(e, kinds.get(market.orderHash(e) ?? "") ?? null));
}

export interface DatedAction extends RewardAction {
  day: string;
}

export async function readRewardActions(): Promise<DatedAction[]> {
  const toBlock = await getLatestBlock();
  const registry = [SELECTOR.CollectionCreated, SELECTOR.TokenMinted, SELECTOR.TokenMintedBatch];

  const sources: Record<string, () => Promise<RewardAction[]>> = {
    "registry:mip-erc721": async () => (await events(STARKNET_COLLECTION_721_CONTRACT, START_BLOCK, toBlock, registry)).flatMap(registryActions),
    "registry:data-tokenization": async () =>
      (await events(STARKNET_DATA_TOKENIZATION_721_CONTRACT, START_BLOCK, toBlock, registry)).flatMap(registryActions),
    "mip-erc1155": () => collectionActions(
      { address: STARKNET_COLLECTION_1155_CONTRACT, fromBlock: START_BLOCK, selectors: [SELECTOR.CollectionDeployed], read: erc1155FactoryEvent },
      { selectors: [SELECTOR.IPMinted], read: erc1155MintActions },
      toBlock,
    ),
    pop: () => collectionActions(
      { address: STARKNET_POP_FACTORY_CONTRACT, fromBlock: POP_FACTORY_START_BLOCK, selectors: [SELECTOR.CollectionCreated], read: popFactoryEvent },
      { selectors: [SELECTOR.Transfer], keys: [["0x0"]], read: popClaimActions },
      toBlock,
    ),
    drop: () => collectionActions(
      { address: STARKNET_DROP_FACTORY_CONTRACT, fromBlock: DROP_FACTORY_START_BLOCK, selectors: [SELECTOR.DropCreated], read: dropFactoryEvent },
      { selectors: [SELECTOR.Claimed, SELECTOR.Issued], read: dropClaimActions },
      toBlock,
    ),
    comments: async () => (await events(STARKNET_NFTCOMMENTS_CONTRACT, START_BLOCK, toBlock, [SELECTOR.CommentAdded])).flatMap(commentActions),
    coins: async () =>
      (await events(STARKNET_CREATOR_COIN_FACTORY_CONTRACT, env.CREATOR_COIN_START_BLOCK, toBlock, [SELECTOR.CreatorCoinCreated])).flatMap(coinActions),
    "marketplace:erc721": () => marketplaceActions(STARKNET_MARKETPLACE_721_CONTRACT, marketplace721, fetchOrderDetails721, toBlock),
    "marketplace:erc1155": () => marketplaceActions(STARKNET_MARKETPLACE_1155_CONTRACT, marketplace1155, fetchOrderDetails1155, toBlock),
  };

  const actions: RewardAction[] = [];
  for (const [source, read] of Object.entries(sources)) {
    const found = await read();
    log.info({ source, actions: found.length }, "Read on-chain actions");
    actions.push(...found);
  }
  actions.sort((a, b) => a.block - b.block);
  const blocks = [...new Set(actions.map((a) => a.block))];
  const days = new Map(
    await mapWithConcurrency(blocks, CONCURRENCY, async (block) => [block, (await getBlockTimestamp(block)).toISOString().slice(0, 10)] as const),
  );
  return actions.map((a) => ({ ...a, day: days.get(a.block)! }));
}

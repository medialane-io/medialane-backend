import { CallData, createAbiParser, events, hash, num, type Abi } from "starknet";
import {
  IPCollectionABI,
  IPCollection1155FactoryABI,
  IPCollection1155ABI,
  POPFactoryABI,
  POPCollectionABI,
  DropFactoryABI,
  DropCollectionABI,
  NFTCommentsABI,
  CreatorCoinFactoryABI,
  IPMarketplaceABI,
  Medialane1155ABI,
} from "@medialane/sdk/starknet";
import { normalizeAddress } from "../utils/starknet.js";
import type { RawStarknetEvent } from "../types/starknet.js";
import type { ActionType } from "./config.js";

// Decoders from Medialane contract events to the actions that earn XP. Each event is decoded with its
// contract's ABI from the SDK, and each decoder reads only the event itself.

export interface RewardAction {
  address: string;
  type: ActionType;
  block: number;
}

const EVENT_NAMES = [
  "CollectionCreated", "TokenMinted", "TokenMintedBatch", "CollectionDeployed", "IPMinted", "Transfer", "DropCreated",
  "Claimed", "Issued", "CommentAdded", "CreatorCoinCreated", "OrderCreated", "OrderFulfilled",
] as const;

export const SELECTOR = Object.fromEntries(
  EVENT_NAMES.map((name) => [name, num.toHex(hash.getSelectorFromName(name))]),
) as Record<(typeof EVENT_NAMES)[number], string>;

type Decoded = { name: string; fields: Record<string, unknown> };

function decoder(abi: Abi): (event: RawStarknetEvent) => Decoded | null {
  const abiEvents = events.getAbiEvents(abi);
  const structs = CallData.getAbiStruct(abi);
  const enums = CallData.getAbiEnum(abi);
  const parser = createAbiParser(abi);
  return (event) => {
    const [parsed] = events.parseEvents([event as never], abiEvents, structs, enums, parser);
    const key = parsed && Object.keys(parsed).find((k) => k.includes("::"));
    return key ? { name: key.slice(key.lastIndexOf("::") + 2), fields: parsed[key] as Record<string, unknown> } : null;
  };
}

const addressOf = (value: unknown): string | null =>
  BigInt(value as bigint) === 0n ? null : normalizeAddress("STARKNET", num.toHex(value as bigint));

function credit(type: ActionType, who: unknown, event: RawStarknetEvent): RewardAction[] {
  const address = addressOf(who);
  return address ? [{ address, type, block: Number(event.block_number) }] : [];
}

// The MIP and data-tokenization registries share one ABI: collections are created and tokens minted in the registry.
const registry = decoder(IPCollectionABI as Abi);
export function registryActions(event: RawStarknetEvent): RewardAction[] {
  const e = registry(event);
  if (e?.name === "CollectionCreated") return credit("create_collection", e.fields.owner, event);
  if (e?.name === "TokenMinted") return credit("mint_asset", e.fields.owner, event);
  if (e?.name === "TokenMintedBatch") return (e.fields.owners as bigint[]).flatMap((owner) => credit("mint_asset", owner, event));
  return [];
}

// A factory event that creates a collection Medialane then reads mints or claims from.
export interface CreatedCollection {
  actions: RewardAction[];
  collection: string | null;
}

function factory(abi: Abi, eventName: string, type: ActionType, creator: string) {
  const decode = decoder(abi);
  return (event: RawStarknetEvent): CreatedCollection => {
    const e = decode(event);
    if (e?.name !== eventName) return { actions: [], collection: null };
    return { actions: credit(type, e.fields[creator], event), collection: addressOf(e.fields.collection_address) };
  };
}

export const erc1155FactoryEvent = factory(IPCollection1155FactoryABI as Abi, "CollectionDeployed", "create_collection", "owner");
export const popFactoryEvent = factory(POPFactoryABI as Abi, "CollectionCreated", "launch_launchpad", "organizer");
export const dropFactoryEvent = factory(DropFactoryABI as Abi, "DropCreated", "launch_launchpad", "organizer");

const erc1155Collection = decoder(IPCollection1155ABI as Abi);
export function erc1155MintActions(event: RawStarknetEvent): RewardAction[] {
  const e = erc1155Collection(event);
  return e?.name === "IPMinted" ? credit("mint_asset", e.fields.recipient, event) : [];
}

// A POP claim is a mint: a Transfer from the zero address.
const popCollection = decoder(POPCollectionABI as Abi);
export function popClaimActions(event: RawStarknetEvent): RewardAction[] {
  const e = popCollection(event);
  return e?.name === "Transfer" && addressOf(e.fields.from) === null ? credit("claim_pop", e.fields.to, event) : [];
}

// One action per claim or issue, whatever its quantity.
const dropCollection = decoder(DropCollectionABI as Abi);
export function dropClaimActions(event: RawStarknetEvent): RewardAction[] {
  const e = dropCollection(event);
  if (e?.name === "Claimed") return credit("claim_drop", e.fields.claimer, event);
  if (e?.name === "Issued") return credit("claim_drop", e.fields.recipient, event);
  return [];
}

const comments = decoder(NFTCommentsABI as Abi);
export function commentActions(event: RawStarknetEvent): RewardAction[] {
  const e = comments(event);
  return e?.name === "CommentAdded" ? credit("comment", e.fields.author, event) : [];
}

const coinFactory = decoder(CreatorCoinFactoryABI as Abi);
export function coinActions(event: RawStarknetEvent): RewardAction[] {
  const e = coinFactory(event);
  return e?.name === "CreatorCoinCreated" ? credit("launch_coin", e.fields.owner, event) : [];
}

export type OrderKind = "listing" | "offer";

export interface Marketplace {
  orderHash(event: RawStarknetEvent): string | null;
  actions(event: RawStarknetEvent, kind: OrderKind | null): RewardAction[];
}

// A listing offers an NFT and an offer offers a token; the kind comes from the order's on-chain details.
function marketplace(abi: Abi): Marketplace {
  const decode = decoder(abi);
  const order = (event: RawStarknetEvent) => {
    const e = decode(event);
    return e?.name === "OrderCreated" || e?.name === "OrderFulfilled" ? e : null;
  };
  return {
    orderHash(event) {
      const e = order(event);
      return e ? num.toHex(e.fields.order_hash as bigint) : null;
    },
    actions(event, kind) {
      const e = order(event);
      if (!e || !kind) return [];
      if (e.name === "OrderCreated") return credit(kind === "listing" ? "list_asset" : "make_offer", e.fields.offerer, event);
      if (kind === "listing") return credit("buy_asset", e.fields.fulfiller, event);
      return [...credit("offer_accepted_seller", e.fields.fulfiller, event), ...credit("offer_accepted_buyer", e.fields.offerer, event)];
    },
  };
}

export const marketplace721 = marketplace(IPMarketplaceABI as Abi);
export const marketplace1155 = marketplace(Medialane1155ABI as Abi);

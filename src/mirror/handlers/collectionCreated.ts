import { num, type BlockIdentifier } from "starknet";
import { IPCollectionABI } from "@medialane/sdk/starknet";
import type { ParsedCollectionCreated } from "../../types/marketplace.js";
import { callRpc } from "../../utils/starknet.js";
import { createLogger } from "../../utils/logger.js";
import { encodeU256 } from "@medialane/sdk";
import { callResultParser, eventDecoder, field } from "../../utils/abi.js";
import type { RawStarknetEvent } from "../../types/starknet.js";

const log = createLogger("handler:collectionCreated");

export interface ResolvedCollection {
  contractAddress: string;
  owner: string;
  name: string | null;
  symbol: string | null;
  baseUri: string | null;
  startBlock: bigint;
}

export interface DecodedCollectionCreated {
  collectionId: string;
  owner: string;
}

const decode = eventDecoder(IPCollectionABI);
const parseCall = callResultParser(IPCollectionABI);

export function decodeCollectionCreatedEvent(
  event: { keys?: string[]; data?: string[] }
): DecodedCollectionCreated | null {
  const e = decode({ keys: event.keys ?? [], data: event.data ?? [] } as RawStarknetEvent);
  if (e?.name !== "CollectionCreated") return null;
  return { collectionId: field.number(e.fields.collection_id), owner: field.address(e.fields.owner) };
}

export async function resolveCollectionCreated(
  event: ParsedCollectionCreated,
  blockIdentifier: BlockIdentifier = "latest",
): Promise<ResolvedCollection | null> {
  const { collectionId, owner, blockNumber, factoryAddress } = event;

  try {
    const [low, high] = encodeU256(BigInt(collectionId));
    const raw = (await callRpc((provider) => provider.callContract({
      contractAddress: factoryAddress,
      entrypoint: "get_collection",
      calldata: [num.toHex(low), num.toHex(high)],
    }, blockIdentifier))) as unknown as string[];

    if (!raw || raw.length < 3) {
      log.warn({ collectionId }, "get_collection returned an empty response");
      return null;
    }

    const collection = parseCall("get_collection", raw) as Record<string, unknown>;
    const name = collection.name as string;
    const symbol = collection.symbol as string;
    const baseUri = collection.base_uri as string;
    const contractAddress = field.nonZeroAddress(collection.ip_nft);
    if (!contractAddress) {
      log.warn({ collectionId }, "ip_nft is zero address, skipping");
      return null;
    }

    const resolvedOwner = field.nonZeroAddress(collection.owner) ?? owner;

    log.info({ collectionId, contractAddress, owner: resolvedOwner, name }, "CollectionCreated resolved");

    return {
      contractAddress,
      owner: resolvedOwner,
      name: name || null,
      symbol: symbol || null,
      baseUri: baseUri || null,
      startBlock: blockNumber,
    };
  } catch (err) {
    log.error({ err, collectionId }, "Failed to resolve CollectionCreated event");
    return null;
  }
}

import { cairo, uint256, Contract, CairoOption, CairoOptionVariant } from "starknet";
import { callRpc, normalizeAddress, createProvider } from "../../utils/starknet.js";
import {
  STARKNET_COLLECTION_1155_CONTRACT, STARKNET_IP_TICKETS_FACTORY_CONTRACT, STARKNET_IP_CLUB_FACTORY_CONTRACT,
  STARKNET_POP_FACTORY_CONTRACT, STARKNET_DROP_FACTORY_CONTRACT,
} from "../../config/constants.js";
import {
  IPCollection1155FactoryABI,
  IPCollection1155ABI,
  IPTicketCollectionFactoryABI,
  IPTicketCollectionABI,
  IPClubFactoryABI,
  IPClubCollectionABI,
  POPFactoryABI,
  POPCollectionABI,
  dropCalls,
} from "@medialane/sdk/starknet";
import type { MintIntentBody, CreateCollectionIntentBody, CreateTierIntentBody } from "../../types/intents.js";
import prisma from "../../db/client.js";
import { uploadJson } from "../metadataPin.js";
import { buildCollectionMetadata } from "@medialane/sdk";
import { resolveServiceForContract } from "../../utils/collection.js";
import { starknet } from "@medialane/sdk/contract";
import { log, encodeByteArray, resolveCollectionContract } from "./shared.js";
import { isListableToken, toIntentCall } from "./calls.js";
import { IntentRefusal } from "./refusal.js";

export const { FACTORY_FAMILY_SERVICE_IDS, TIER_SERVICE_IDS, COLLECTION_SERVICE_IDS } = starknet;
type FactoryFamilyServiceId = typeof FACTORY_FAMILY_SERVICE_IDS[number];

const FACTORY_FAMILY_SERVICES: Record<FactoryFamilyServiceId, { factoryAddress: string; factoryAbi: unknown; collectionAbi: unknown }> = {
  "mip-erc1155": {
    factoryAddress: STARKNET_COLLECTION_1155_CONTRACT,
    factoryAbi: IPCollection1155FactoryABI,
    collectionAbi: IPCollection1155ABI,
  },
  "ip-tickets": {
    factoryAddress: STARKNET_IP_TICKETS_FACTORY_CONTRACT,
    factoryAbi: IPTicketCollectionFactoryABI,
    collectionAbi: IPTicketCollectionABI,
  },
  "ip-ticketing": {
    factoryAddress: STARKNET_IP_TICKETS_FACTORY_CONTRACT,
    factoryAbi: IPTicketCollectionFactoryABI,
    collectionAbi: IPTicketCollectionABI,
  },
  "ip-club": {
    factoryAddress: STARKNET_IP_CLUB_FACTORY_CONTRACT,
    factoryAbi: IPClubFactoryABI,
    collectionAbi: IPClubCollectionABI,
  },
};

function isFactoryFamilyService(service: string | null): service is FactoryFamilyServiceId {
  return service != null && Object.prototype.hasOwnProperty.call(FACTORY_FAMILY_SERVICES, service);
}

const NOT_COLLECTION_OWNER = "This collection belongs to another account. Choose one of your collections and try again.";

async function assertFactoryCollectionOwner(collectionAddress: string, expectedOwner: string): Promise<void> {
  const result = await callRpc((provider) => provider.callContract({
    contractAddress: collectionAddress,
    entrypoint: "owner",
    calldata: [],
  }));
  const onChainOwner = normalizeAddress("STARKNET", result[0]);
  if (onChainOwner !== expectedOwner) {
    throw new IntentRefusal(NOT_COLLECTION_OWNER);
  }
}

const REGISTRY_COMPATIBLE_SERVICES = new Set(["mip-erc721", "ip-erc721", "data-tokenization-erc721"]);

export async function buildMintIntent(body: MintIntentBody) {
  const owner = normalizeAddress("STARKNET", body.owner);
  const recipient = normalizeAddress("STARKNET", body.recipient);
  const contractAddress = resolveCollectionContract(body.collectionContract);
  const service = body.collectionContract
    ? await resolveServiceForContract(prisma, "STARKNET", contractAddress)
    : "mip-erc721";

  if (isFactoryFamilyService(service)) {
    const family = FACTORY_FAMILY_SERVICES[service];
    if (body.royaltyBps && service !== "mip-erc1155") {
      throw new Error(`royaltyBps has no effect on a ${service} mint — set it via CREATE_TIER instead.`);
    }
    await assertFactoryCollectionOwner(contractAddress, owner);
    const collection = new Contract({ abi: family.collectionAbi as never, address: contractAddress, providerOrAccount: createProvider() as never });

    if (service === "mip-erc1155") {
      if (!body.tokenUri || !body.value) {
        throw new Error("tokenUri and value are required to mint a new mip-erc1155 edition");
      }
      const call = collection.populate("mint_edition", [recipient, cairo.uint256(body.value), body.tokenUri]);
      if (!body.royaltyBps) return { calls: [call] };
      const [low, high] = await callRpc((provider) => provider.callContract({
        contractAddress,
        entrypoint: "total_editions",
        calldata: [],
      }));
      const nextTokenId = uint256.uint256ToBN({ low: low!, high: high! }) + 1n;
      const royalty = collection.populate("set_token_royalty", [cairo.uint256(nextTokenId), owner, body.royaltyBps]);
      return { calls: [call, royalty] };
    }

    if (!body.tokenId || !body.amount) {
      throw new Error(`tokenId and amount are required to mint on ${service} — create the tier first via CREATE_TIER`);
    }
    const call = collection.populate("mint", [recipient, cairo.uint256(body.tokenId), cairo.uint256(body.amount)]);
    return { calls: [call] };
  }

  if (service === "pop-protocol") {
    const collection = new Contract({ abi: POPCollectionABI as never, address: contractAddress, providerOrAccount: createProvider() as never });
    const call = collection.populate("issue", [recipient, body.customUri ?? ""]);
    return { calls: [call] };
  }

  if (service && !REGISTRY_COMPATIBLE_SERVICES.has(service)) {
    throw new Error(
      `Service "${service}" does not support the intents-based mint flow. Supported: mip-erc721, ip-erc721, ${FACTORY_FAMILY_SERVICE_IDS.join(", ")}.`,
    );
  }

  if (!body.collectionId || !body.tokenUri) {
    throw new Error("collectionId and tokenUri are required for a registry mint");
  }
  const id = cairo.uint256(body.collectionId);

  const ownershipResult = await callRpc((provider) => provider.callContract({
    contractAddress,
    entrypoint: "is_collection_owner",
    calldata: [id.low.toString(), id.high.toString(), owner],
  }));
  if (!ownershipResult[0] || BigInt(ownershipResult[0]) === 0n) {
    throw new IntentRefusal(NOT_COLLECTION_OWNER);
  }

  const calldata = [
    id.low.toString(),
    id.high.toString(),
    recipient,
    ...encodeByteArray(body.tokenUri),
    (body.royaltyBps ?? 0).toString(),
  ];
  return { calls: [{ contractAddress, entrypoint: "mint", calldata }] };
}

const METADATA_NOT_PINNED = "We could not save the collection details. Please try again.";

async function pinCollectionMetadata(body: CreateCollectionIntentBody): Promise<string> {
  try {
    const baseUri = await uploadJson(
      buildCollectionMetadata({
        name: body.name,
        description: body.description,
        image: body.image,
        owner: normalizeAddress("STARKNET", body.owner),
      }),
    );
    log.info({ name: body.name, baseUri }, "Collection metadata uploaded to IPFS");
    return baseUri;
  } catch (err) {
    log.warn({ err }, "Failed to upload collection metadata to IPFS");
    throw new IntentRefusal(METADATA_NOT_PINNED);
  }
}

export async function buildCreateCollectionIntent(body: CreateCollectionIntentBody) {
  if (body.service === "drop-collection") return buildCreateDropIntent(body);

  const baseUri = body.baseUri || await pinCollectionMetadata(body);

  if (isFactoryFamilyService(body.service ?? null)) {
    const family = FACTORY_FAMILY_SERVICES[body.service as FactoryFamilyServiceId];
    const factory = new Contract({ abi: family.factoryAbi as never, address: family.factoryAddress, providerOrAccount: createProvider() as never });
    const call = factory.populate("deploy_collection", [body.name, body.symbol, baseUri]);
    return { calls: [call] };
  }

  if (body.service === "pop-protocol") {
    const factory = new Contract({ abi: POPFactoryABI as never, address: STARKNET_POP_FACTORY_CONTRACT, providerOrAccount: createProvider() as never });
    const call = factory.populate("create_collection", [body.name, body.symbol, baseUri, body.claimEndTimestamp ?? 0]);
    return { calls: [call] };
  }

  const contract = resolveCollectionContract(body.collectionContract, body.service);
  const calldata = [
    ...encodeByteArray(body.name),
    ...encodeByteArray(body.symbol),
    ...encodeByteArray(baseUri),
  ];
  return { calls: [{ contractAddress: contract, entrypoint: "create_collection", calldata }] };
}

function buildCreateDropIntent(body: CreateCollectionIntentBody) {
  if (!body.baseUri) throw new IntentRefusal("baseUri is required for a drop");
  if (!body.maxSupply || !body.terms) throw new IntentRefusal("maxSupply and terms are required for a drop");
  const { terms } = body;
  if (terms.endTime !== 0 && terms.endTime <= terms.startTime) throw new IntentRefusal("The sale must end after it starts");
  if (BigInt(terms.price) > 0n && !isListableToken(terms.paymentToken)) throw new IntentRefusal("Unknown payment token");
  const call = dropCalls.create(STARKNET_DROP_FACTORY_CONTRACT, {
    name: body.name,
    symbol: body.symbol,
    baseUri: body.baseUri,
    maxSupply: body.maxSupply,
    terms,
    allowlistRoot: body.allowlistRoot,
  });
  return { calls: [toIntentCall(call)] };
}

export async function buildCreateTierIntent(body: CreateTierIntentBody) {
  if (!isFactoryFamilyService(body.service) || body.service === "mip-erc1155") {
    throw new Error(`CREATE_TIER is only supported for ${TIER_SERVICE_IDS.join(", ")}, got "${body.service}"`);
  }
  const family = FACTORY_FAMILY_SERVICES[body.service];

  const collectionAddress = normalizeAddress("STARKNET", body.collection);
  const owner = normalizeAddress("STARKNET", body.owner);
  await assertFactoryCollectionOwner(collectionAddress, owner);

  const collection = new Contract({ abi: family.collectionAbi as never, address: collectionAddress, providerOrAccount: createProvider() as never });

  const startTime = body.startTime != null
    ? new CairoOption(CairoOptionVariant.Some, body.startTime)
    : new CairoOption(CairoOptionVariant.None);
  const endTime = body.endTime != null
    ? new CairoOption(CairoOptionVariant.Some, body.endTime)
    : new CairoOption(CairoOptionVariant.None);

  const entrypoint = body.service === "ip-club" ? "create_membership" : "create_ticket";
  const call = collection.populate(entrypoint, [
    cairo.uint256(body.maxSupply),
    startTime,
    endTime,
    body.royaltyBps,
    body.metadataUri,
  ]);
  return { calls: [call] };
}

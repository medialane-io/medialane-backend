import { buildCollectionMetadata, type MintServiceId } from "@medialane/sdk";
import { starknet } from "@medialane/sdk/contract";
import { buildIntent, readNextEditionId, resolveIntentInputs, type IntentReaders } from "@medialane/sdk/starknet";
import { cairo } from "starknet";
import prisma from "../../db/client.js";
import type { CreateCollectionIntentBody, CreateTierIntentBody, MintIntentBody } from "../../types/intents.js";
import { resolveServiceForContract } from "../../utils/collection.js";
import { callRpc, normalizeAddress } from "../../utils/starknet.js";
import { uploadJson } from "../metadataPin.js";
import { IntentRefusal } from "./refusal.js";
import { sdkConfig } from "./sdkConfig.js";

export const mintReaders: Pick<IntentReaders, "nextEditionId"> = {
  nextEditionId: (collection) => callRpc((provider) => readNextEditionId(provider, collection)),
};

const addr = (address: string) => normalizeAddress("STARKNET", address);

const read = (contractAddress: string, entrypoint: string, calldata: string[] = []) =>
  callRpc((provider) => provider.callContract({ contractAddress, entrypoint, calldata }));

const includes = (ids: readonly string[], id: string) => ids.includes(id);

async function ownsCollection(owner: string, contract: string, service: string, collectionId?: string): Promise<boolean> {
  if (includes(starknet.FACTORY_FAMILY_SERVICE_IDS, service)) return addr((await read(contract, "owner"))[0]!) === owner;
  const id = cairo.uint256(collectionId!);
  const [owned] = await read(contract, "is_collection_owner", [id.low.toString(), id.high.toString(), owner]);
  return Boolean(owned) && BigInt(owned!) !== 0n;
}

async function assertOwner(...collection: Parameters<typeof ownsCollection>): Promise<void> {
  if (!(await ownsCollection(...collection))) {
    throw new IntentRefusal("This collection belongs to another account. Choose one of your collections and try again.");
  }
}

const SELF_ISSUED = ["pop-protocol", "certificate-emission"];

/** A request that doesn't name its service is resolved from the indexed collection. */
async function mintService(body: MintIntentBody): Promise<MintServiceId> {
  if (body.service) return body.service;
  const indexed = body.collectionContract && (await resolveServiceForContract(prisma, "STARKNET", body.collectionContract));
  const service = indexed || "mip-erc721";
  if (!includes(starknet.MINT_SERVICE_IDS, service)) throw new IntentRefusal("This collection can't be minted into this way");
  return service as MintServiceId;
}

export async function buildMintIntent(body: MintIntentBody) {
  const service = await mintService(body);
  const params = { ...body, service };
  const built = buildIntent("mint", params, await resolveIntentInputs("mint", params, mintReaders as IntentReaders), sdkConfig);
  if (!SELF_ISSUED.includes(service)) await assertOwner(addr(body.owner), built.calls[0]!.contractAddress, service, body.collectionId);
  return built;
}

export async function buildCreateCollectionIntent(body: CreateCollectionIntentBody) {
  const storeDetails = !body.baseUri && body.service !== "drop-collection";
  const baseUri = storeDetails ? await uploadJson(buildCollectionMetadata({ ...body, owner: addr(body.owner) })) : body.baseUri;
  return buildIntent("create-collection", { ...body, baseUri }, {}, sdkConfig);
}

export async function buildCreateTierIntent(body: CreateTierIntentBody) {
  const built = buildIntent("create-tier", body, {}, sdkConfig);
  await assertOwner(addr(body.owner), addr(body.collection), body.service);
  return built;
}

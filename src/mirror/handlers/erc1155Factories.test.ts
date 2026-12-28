import { beforeEach, expect, mock, test } from "bun:test";
import { CallData, byteArray, hash } from "starknet";
import * as realCollection from "../../utils/collection.js";
import type { RawStarknetEvent } from "../../types/starknet.js";

let saved: Array<Record<string, unknown>> = [];
mock.module("../../utils/collection.js", () => ({
  ...realCollection,
  upsertCollectionFromFactory: async (_db: unknown, params: Record<string, unknown>) => void saved.push(params),
}));
const enqueued: unknown[] = [];
mock.module("../../orchestrator/worker.js", () => ({ worker: { enqueue: (job: unknown) => void enqueued.push(job) } }));

const { handleIP1155CollectionDeployed, handleIPClubDeployed, handleIPTicketsCollectionDeployed } = await import("./erc1155Factories.js");

const OWNER = "0x0283e70573f8765763ffe6e0cbd74eec816cf195826443a96b64a50d7a4b9849";
const COLLECTION = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const text = (s: string) => CallData.compile([byteArray.byteArrayFromString(s)]);

const event = (name: string, collection = COLLECTION, baseUri: string[] = text("ipfs://base")): RawStarknetEvent => ({
  block_hash: "0xb",
  block_number: 42,
  transaction_hash: "0x1",
  from_address: "0xfac",
  keys: [hash.getSelectorFromName(name), collection, OWNER],
  data: [...text("Pilot"), ...text("PLT"), ...baseUri],
});

beforeEach(() => {
  saved = [];
  enqueued.length = 0;
});

test.each([
  ["mip-erc1155", handleIP1155CollectionDeployed, "CollectionDeployed", "ipfs://base"],
  ["ip-tickets", handleIPTicketsCollectionDeployed, "CollectionDeployed", null],
  ["ip-club", handleIPClubDeployed, "ClubDeployed", null],
] as const)("%s collections are saved under their own service", async (service, handle, name, baseUri) => {
  expect(await handle(event(name))).toBe(COLLECTION);
  expect(saved).toEqual([
    { chain: "STARKNET", contractAddress: COLLECTION, service, standard: "ERC1155", name: "Pilot", symbol: "PLT", baseUri, owner: OWNER, startBlock: 42n },
  ]);
  expect(enqueued).toEqual([{ type: "COLLECTION_METADATA_FETCH", chain: "STARKNET", contractAddress: COLLECTION }]);
});

test("an event of another kind, or without a collection address, saves nothing", async () => {
  expect(await handleIPClubDeployed(event("CollectionDeployed"))).toBeNull();
  expect(await handleIPTicketsCollectionDeployed(event("CollectionDeployed", "0x0"))).toBeNull();
  expect(saved).toEqual([]);
});

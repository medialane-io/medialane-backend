import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import type { PrismaClient } from "@prisma/client";
import { PassportABI, PassportFactoryABI } from "@medialane/sdk/starknet";
import { emitEvent } from "../../../test/chainEvents.js";
import { normalizeAddress } from "../../utils/starknet.js";

const databaseUrl = process.env.SQL_TEST_DATABASE_URL;

const actualWorker = await import("../../orchestrator/worker.js");
mock.module("../../orchestrator/worker.js", () => ({ ...actualWorker, worker: { enqueue: () => {} } }));

describe.skipIf(!databaseUrl)("passports, from chain events to the API", () => {
  let prisma: PrismaClient;
  let get: (path: string) => Promise<{ status: number; data: any; meta: any }>;
  let index: (events: ReturnType<typeof emitEvent>[]) => Promise<void>;
  let addStamps: (events: ReturnType<typeof emitEvent>[]) => Promise<void>;

  const base = BigInt(Date.now()) * 1_000_000n;
  const addr = (n: number) => normalizeAddress("STARKNET", "0x" + (base + BigInt(n)).toString(16));
  const [band, ana, bia, tour, week] = [1, 2, 3, 4, 5].map(addr) as [string, string, string, string, string];
  const [rio, sp, bh, extra] = [11, 12, 13, 14].map(addr) as [string, string, string, string];
  const chain = "STARKNET" as const;

  const created = (address: string, id: number, stamps: string[], required: number, block: number) =>
    emitEvent(PassportFactoryABI, addr(99), "PassportCreated", {
      passport_id: id, organizer: band, passport_address: address, name: `Passport ${id}`, symbol: "P", base_uri: "ipfs://p", stamps, required,
    }, block);
  const hold = (contractAddress: string, owner: string, tokenId = "1", amount = "1") =>
    prisma.tokenBalance.create({ data: { chain, contractAddress, tokenId, owner, amount } });

  beforeAll(async () => {
    prisma = (await import("../../db/client.js")).default;
    const { handlePassportCreated, applyStampsAdded } = await import("../../mirror/handlers/passport.js");
    const passports = (await import("./passports.js")).default;
    index = async (events) => { for (const e of events) await handlePassportCreated(e); };
    addStamps = applyStampsAdded;
    get = async (path) => {
      const res = await passports.request(path);
      return { status: res.status, ...((await res.json()) as { data: any; meta: any }) };
    };
    for (const [contractAddress, name] of [[rio, "Rio"], [sp, "São Paulo"], [bh, "BH"]] as const) {
      await prisma.collection.create({ data: { chain, contractAddress, name, image: `ipfs://${name}`, standard: "ERC721", service: "pop-protocol", startBlock: 1n } });
    }
    await index([created(tour, 1, [rio, sp, bh], 2, 10), created(week, 2, [bh], 1, 11)]);
  });

  afterAll(async () => { await prisma.$disconnect(); });

  test("a passport shows its organizer, rule and stamps in the contract's order", async () => {
    const { data } = await get(`/${tour}`);
    expect(data).toMatchObject({ contractAddress: tour, organizer: band, name: "Passport 1", required: 2, holders: 0, createdBlock: "10" });
    expect(data.stamps.map((s: { name: string }) => s.name)).toEqual(["Rio", "São Paulo", "BH"]);
    expect(data.held).toBeUndefined();
  });

  test("an added stamp goes last, once, however often its event is read", async () => {
    const event = emitEvent(PassportABI, tour, "StampAdded", { collection: extra }, 12);
    await addStamps([event]);
    await addStamps([event]);
    await index([created(tour, 1, [rio, sp, bh], 2, 10)]);
    const { data } = await get(`/${tour}`);
    expect(data.stamps.map((s: { contractAddress: string }) => s.contractAddress)).toEqual([rio, sp, bh, extra]);
    expect(data.stamps[3]).toEqual({ contractAddress: extra, name: null, image: null });
  });

  test("a person's stamps are shown with or without the passport, and a burned one is gone", async () => {
    await hold(rio, ana);
    await hold(sp, ana, "1", "0");
    await hold(rio, bia, "2");
    await hold(sp, bia, "2");
    expect((await get(`/${tour}?holder=${ana}`)).data).toMatchObject({ held: [rio], tokenId: null });
    await hold(tour, ana, "4");
    await hold(tour, bia, "5");
    await hold(week, ana, "1", "0");
    expect((await get(`/${tour}?holder=${ana}`)).data).toMatchObject({ held: [rio], tokenId: "4", holders: 2 });
  });

  test("the list keeps to one organizer, or to the passports a person has now", async () => {
    expect((await get(`/?organizer=${band}`)).data.map((p: { contractAddress: string }) => p.contractAddress)).toEqual([week, tour]);
    const mine = await get(`/?holder=${ana}`);
    expect(mine.data.map((p: any) => [p.contractAddress, p.held, p.tokenId])).toEqual([[tour, [rio], "4"]]);
    expect(mine.meta.total).toBe(1);
    expect((await get(`/?holder=${band}`)).data).toEqual([]);
  });

  test("the list finds a passport by part of its name, in any case", async () => {
    const names = async (query: string) => (await get(`?query=${encodeURIComponent(query)}`)).data.map((p: { name: string }) => p.name);
    expect(await names("PORT 2")).toEqual(["Passport 2"]);
    expect(await names("nothing like it")).toEqual([]);
    expect((await names("  ")).length).toBe((await get("")).data.length);
  });

  test("holders are listed with their progress, the fullest first", async () => {
    const { data, meta } = await get(`/${tour}/holders`);
    expect(data).toEqual([
      { address: bia, tokenId: "5", held: 2, complete: true },
      { address: ana, tokenId: "4", held: 1, complete: false },
    ]);
    expect(meta).toMatchObject({ total: 2, complete: 1 });
    const second = await get(`/${tour}/holders?page=2&limit=1`);
    expect(second.data.map((h: { address: string }) => h.address)).toEqual([ana]);
    expect(second.meta).toMatchObject({ total: 2, complete: 1 });
  });

  test("a hidden passport is not shown, and a hidden stamp loses its name and image", async () => {
    await prisma.collection.updateMany({ where: { contractAddress: { in: [week, sp] } }, data: { isHidden: true } });
    expect((await get(`/${week}`)).status).toBe(404);
    expect((await get(`/?organizer=${band}`)).data).toHaveLength(1);
    expect((await get(`/${tour}`)).data.stamps[1]).toEqual({ contractAddress: sp, name: null, image: null });
  });

  test("a bad address is refused", async () => {
    expect((await get("/nope")).status).toBe(400);
    expect((await get("/?holder=nope")).status).toBe(400);
    expect((await get(`/${addr(500)}`)).status).toBe(404);
  });
});

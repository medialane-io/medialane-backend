import { expect, test } from "bun:test";
import { createKeyCheck } from "./linkedKey.js";

function setup(owners: string[] | Error) {
  const chain = { owners, reads: 0, time: 0 };
  const check = createKeyCheck(async () => {
    chain.reads++;
    if (chain.owners instanceof Error) throw chain.owners;
    return chain.owners;
  }, () => chain.time);
  return { chain, check };
}

test("a key that is an owner is read from the chain once a minute", async () => {
  const { chain, check } = setup(["0x0a"]);
  expect(await check("0x1", "0xa")).toBe(true);
  chain.owners = [];
  chain.time = 59_999;
  expect(await check("0x1", "0xa")).toBe(true);
  expect(chain.reads).toBe(1);
  chain.time = 60_000;
  expect(await check("0x1", "0xa")).toBe(false);
});

test("a key added after a no counts at once", async () => {
  const { chain, check } = setup([]);
  expect(await check("0x1", "0xa")).toBe(false);
  chain.owners = ["0xa"];
  expect(await check("0x1", "0xa")).toBe(true);
});

test("one wallet's answer is never used for another wallet or key", async () => {
  const { chain, check } = setup(["0xa"]);
  await check("0x1", "0xa");
  chain.owners = [];
  expect(await check("0x2", "0xa")).toBe(false);
  expect(await check("0x1", "0xb")).toBe(false);
});

test("when the chain cannot be read, there is no answer", async () => {
  const { check } = setup(new Error("offline"));
  await expect(check("0x1", "0xa")).rejects.toThrow("offline");
});

import { describe, expect, test } from "bun:test";
import { typedData as starknetTypedData } from "starknet";
import { computeOwnerGuid, generateStarkKeyPair, signWithPrivateKey, siwsTypedData } from "@medialane/sdk/starknet";
import { verifyOwnerKey } from "./ownerKeyProof.js";

const WALLET = "0x0000000000000000000000000000000000000000000000000000000000000abc";
const key = generateStarkKeyPair();
const other = generateStarkKeyPair();
const typedData = siwsTypedData(WALLET, "n1");
const sign = (privateKey: string, wallet = WALLET, data = typedData) => signWithPrivateKey(privateKey, starknetTypedData.getMessageHash(data, wallet));
const owners = (...keys: string[]) => async () => keys.map((pubkey) => computeOwnerGuid(pubkey));

describe("the key of a wallet's owner", () => {
  test("proves the wallet when it is an owner onchain and signed the message", async () => {
    const verify = verifyOwnerKey(key.publicKeyHex, owners(other.publicKeyHex, key.publicKeyHex));
    expect(await verify({ chain: "STARKNET", address: WALLET, typedData, signature: sign(key.privateKeyHex) })).toEqual({ ok: true });
  });

  test("proves nothing when it is not an owner", async () => {
    const verify = verifyOwnerKey(key.publicKeyHex, owners(other.publicKeyHex));
    expect((await verify({ chain: "STARKNET", address: WALLET, typedData, signature: sign(key.privateKeyHex) })).ok).toBe(false);
  });

  test("proves nothing when another key signed", async () => {
    const verify = verifyOwnerKey(key.publicKeyHex, owners(key.publicKeyHex));
    expect((await verify({ chain: "STARKNET", address: WALLET, typedData, signature: sign(other.privateKeyHex) })).ok).toBe(false);
  });

  test("proves nothing for another message, or a signature of another shape", async () => {
    const verify = verifyOwnerKey(key.publicKeyHex, owners(key.publicKeyHex));
    const signed = sign(key.privateKeyHex, WALLET, siwsTypedData(WALLET, "n2"));
    expect((await verify({ chain: "STARKNET", address: WALLET, typedData, signature: signed })).ok).toBe(false);
    expect((await verify({ chain: "STARKNET", address: WALLET, typedData, signature: ["0x1", "0x2", "0x3"] })).ok).toBe(false);
  });
});

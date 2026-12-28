import { cairo } from "starknet";
import { callRpc, normalizeAddress } from "../../utils/starknet.js";
import { STARKNET_MARKETPLACE_721_CONTRACT, STARKNET_MARKETPLACE_1155_CONTRACT } from "../../config/constants.js";
import { createLogger } from "../../utils/logger.js";

export const log = createLogger("intent");

export async function fetchCounter1155(address: string): Promise<string> {
  return fetchCounterFromContract(STARKNET_MARKETPLACE_1155_CONTRACT, address);
}

export function toHex(value: string | number | bigint): string {
  if (typeof value === "string") {
    if (value.startsWith("0x")) return value;
    try {
      return "0x" + BigInt(value).toString(16);
    } catch {
      return value;
    }
  }
  return "0x" + BigInt(value).toString(16);
}

export async function fetchCounter(address: string): Promise<string> {
  return fetchCounterFromContract(STARKNET_MARKETPLACE_721_CONTRACT, address);
}

async function fetchCounterFromContract(contractAddress: string, address: string): Promise<string> {
  const result = await callRpc((provider) =>
    provider.callContract({
      contractAddress,
      entrypoint: "get_counter",
      calldata: [normalizeAddress("STARKNET", address)],
    }),
  );
  if (!result?.[0]) throw new Error("Counter RPC returned no result");
  return BigInt(result[0]).toString();
}

export function royaltyInfoCalldata(tokenId: string): string[] {
  const id = cairo.uint256(tokenId);
  return [toHex(BigInt(id.low)), toHex(BigInt(id.high)), toHex(10000), "0x0"];
}

export async function fetchRoyaltyMaxBps(nftContract: string, tokenId: string): Promise<string> {
  const calldata = royaltyInfoCalldata(tokenId);
  try {
    const result = await callRpc((provider) =>
      provider.callContract({
        contractAddress: normalizeAddress("STARKNET", nftContract),
        entrypoint: "royalty_info",
        calldata,
      }),
    );

    if (result?.[1] !== undefined) return BigInt(result[1]).toString();
  } catch {

  }
  return "0";
}

export function generateSalt(): string {

  const bytes = new Uint8Array(31);
  crypto.getRandomValues(bytes);
  return "0x" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

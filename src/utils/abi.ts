import { CallData, createAbiParser, events, num, type Abi } from "starknet";
import { normalizeAddress } from "./starknet.js";
import type { RawStarknetEvent } from "../types/starknet.js";

// The one way Medialane contract events and call results are decoded: by the contract's ABI from the SDK, into
// named fields. Contracts outside Medialane (any ERC-721 or ERC-1155 collection) are decoded by their token
// standard instead.

export interface DecodedEvent {
  name: string;
  fields: Record<string, unknown>;
}

export function eventDecoder(abi: unknown): (event: RawStarknetEvent) => DecodedEvent | null {
  const contractAbi = abi as Abi;
  const abiEvents = events.getAbiEvents(contractAbi);
  const structs = CallData.getAbiStruct(contractAbi);
  const enums = CallData.getAbiEnum(contractAbi);
  const parser = createAbiParser(contractAbi);
  return (event) => {
    try {
      const normalized = { ...event, keys: event.keys.map((k) => num.toHex(k)), data: (event.data ?? []).map((d) => num.toHex(d)) };
      const [parsed] = events.parseEvents([normalized as never], abiEvents, structs, enums, parser);
      const key = parsed && Object.keys(parsed).find((k) => k.includes("::"));
      return key ? { name: key.slice(key.lastIndexOf("::") + 2), fields: parsed[key] as Record<string, unknown> } : null;
    } catch {
      return null;
    }
  };
}

// A method with one output parses to that value; with several, to an object of named fields.
export function callResultParser(abi: unknown): (method: string, result: string[]) => unknown {
  const calls = new CallData(abi as Abi);
  return (method, result) => calls.parse(method, result);
}

// Field readers for decoded values.
export const field = {
  address: (value: unknown): string => normalizeAddress("STARKNET", num.toHex(value as bigint)),
  nonZeroAddress: (value: unknown): string | null =>
    BigInt(value as bigint) === 0n ? null : normalizeAddress("STARKNET", num.toHex(value as bigint)),
  number: (value: unknown): string => BigInt(value as bigint).toString(),
  hex: (value: unknown): string => num.toHex(value as bigint),
};

import { hash, num } from "starknet";
import type { RawStarknetEvent } from "../src/types/starknet.js";

// Serializes an event exactly as a contract emits it, from the event's members in the contract's ABI.

type AbiEntry = { type: string; kind?: string; name: string; members?: Array<{ name: string; type: string; kind: string }> };

export function emitEvent(
  abi: unknown,
  emitter: string,
  name: string,
  values: Record<string, unknown>,
  block = 1,
): RawStarknetEvent {
  const event = (abi as AbiEntry[]).find((x) => x.type === "event" && x.kind === "struct" && x.name.endsWith(`::${name}`));
  if (!event) throw new Error(`No event ${name} in the ABI`);
  const keys = [num.toHex(hash.getSelectorFromName(name))];
  const data: string[] = [];
  for (const m of event.members!) (m.kind === "key" ? keys : data).push(...felts(m.type, values[m.name]));
  return { from_address: emitter, keys, data, block_number: block, transaction_hash: num.toHex(block) } as unknown as RawStarknetEvent;
}

function felts(type: string, value: unknown): string[] {
  if (type.startsWith("core::option::Option")) return value == null ? ["0x1"] : ["0x0", num.toHex(value as string)];
  const item = /^core::array::(?:Span|Array)::<(.+)>$/.exec(type)?.[1];
  if (item) return [num.toHex((value as unknown[]).length), ...(value as unknown[]).flatMap((v) => felts(item, v))];
  if (type.endsWith("::u256")) {
    const v = BigInt(value as string);
    return [num.toHex(v & (2n ** 128n - 1n)), num.toHex(v >> 128n)];
  }
  if (type.endsWith("::ByteArray")) return byteArrayFelts(value as string);
  if (type.endsWith("::bool")) return [value ? "0x1" : "0x0"];
  return [num.toHex(value as string)];
}

// A Cairo ByteArray of UTF-8 bytes: full 31-byte words, then the pending word and its length.
export function byteArrayFelts(str: string): string[] {
  const bytes = new TextEncoder().encode(str);
  const words = Math.floor(bytes.length / 31);
  const word = (from: number, to: number) => bytes.slice(from, to).reduce((acc, b) => (acc << 8n) | BigInt(b), 0n);
  const out = [num.toHex(words)];
  for (let w = 0; w < words; w++) out.push(num.toHex(word(w * 31, w * 31 + 31)));
  out.push(num.toHex(word(words * 31, bytes.length)), num.toHex(bytes.length % 31));
  return out;
}

import { sameFelt } from "@medialane/sdk/starknet";
import { ownersOnchain } from "./ownersOnchain.js";

const FRESH_MS = 60_000;
const MAX_REMEMBERED = 10_000;

/** Says whether a key is an owner of a wallet onchain. A yes is remembered for a minute, a no never is, and a failed read throws. */
export function createKeyCheck(ownersOf: (address: string) => Promise<string[]> = ownersOnchain, now: () => number = Date.now) {
  const until = new Map<string, number>();
  return async (address: string, ownerGuid: string): Promise<boolean> => {
    const id = `${address}:${ownerGuid}`;
    if ((until.get(id) ?? 0) > now()) return true;
    until.delete(id);
    if (!(await ownersOf(address)).some((guid) => sameFelt(guid, ownerGuid))) return false;
    if (until.size >= MAX_REMEMBERED) until.clear();
    until.set(id, now() + FRESH_MS);
    return true;
  };
}

export const keyIsOwner = createKeyCheck();

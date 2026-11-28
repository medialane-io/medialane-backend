import type { HeldWallet } from "./heldWallet.js";

export const heldForTest = (address: string): HeldWallet => ({ address }) as HeldWallet;

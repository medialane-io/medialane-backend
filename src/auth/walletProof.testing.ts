import type { Chain } from "@prisma/client";
import { normalizeAddress } from "../utils/starknet.js";
import type { ProvenWallet } from "./walletProof.js";

export const provenForTest = (address: string, chain: Chain = "STARKNET") =>
  ({ chain, address: normalizeAddress(chain, address) }) as unknown as ProvenWallet;

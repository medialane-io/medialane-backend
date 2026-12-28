import type { z } from "zod";
import type { starknet } from "@medialane/sdk/contract";

export type FulfillOrderIntentBody = z.output<typeof starknet.fulfillSchema>;
export type MintIntentBody = z.output<typeof starknet.mintSchema>;
export type CreateCollectionIntentBody = z.output<typeof starknet.createCollectionSchema>;
export type CreateTierIntentBody = z.output<typeof starknet.createTierSchema>;
export type CreateCoinIntentBody = z.output<typeof starknet.createCoinSchema>;
export type LaunchCoinIntentBody = z.output<typeof starknet.launchCoinSchema>;

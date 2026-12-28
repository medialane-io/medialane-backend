import type { z } from "zod";
import type { starknet } from "@medialane/sdk/contract";

export type FulfillOrderIntentBody = z.output<typeof starknet.fulfillSchema>;
export type MintIntentBody = z.output<typeof starknet.mintSchema> & { customUri?: string };
export type CreateCollectionIntentBody = z.output<typeof starknet.createCollectionSchema>;
export type CreateTierIntentBody = Omit<z.output<typeof starknet.createTierSchema>, "service"> & { service: string };
export type CreateCoinIntentBody = z.output<typeof starknet.createCoinSchema>;
export type LaunchCoinIntentBody = z.output<typeof starknet.launchCoinSchema>;

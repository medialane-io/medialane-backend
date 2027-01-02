import { getOwners } from "@medialane/sdk/starknet";
import { createProvider } from "../utils/starknet.js";

export const ownersOnchain = async (address: string): Promise<string[]> => (await getOwners(createProvider(), address)).map((owner) => owner.guid);

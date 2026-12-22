import { shortString } from "starknet";
import prisma from "../../db/client.js";
import { CreatorCoinFactoryABI } from "@medialane/sdk/starknet";
import { eventDecoder, field } from "../../utils/abi.js";
import { upsertCoin } from "../../utils/coin.js";
import { ZERO_ADDRESS } from "../../config/constants.js";
import { createLogger } from "../../utils/logger.js";
import type { RawStarknetEvent } from "../../types/starknet.js";

const log = createLogger("mirror:creatorCoinFactory");

const decode = eventDecoder(CreatorCoinFactoryABI);

function decodeShortStr(felt: string): string | null {
  try {
    const s = shortString.decodeShortString(felt);
    return s.length > 0 ? s : null;
  } catch {
    return null;
  }
}

export async function handleCreatorCoinCreated(event: RawStarknetEvent): Promise<string | null> {
  const txHash = event.transaction_hash ?? "";
  try {
    const e = decode(event);
    if (e?.name !== "CreatorCoinCreated") {
      log.warn({ txHash }, "CreatorCoinCreated could not be decoded, skipping");
      return null;
    }

    const owner = field.address(e.fields.owner);
    const name = decodeShortStr(field.hex(e.fields.name));
    const symbol = decodeShortStr(field.hex(e.fields.symbol));
    const totalSupply = field.number(e.fields.initial_supply);
    const coinAddress = field.address(e.fields.creator_coin_address);

    if (coinAddress === ZERO_ADDRESS) {
      log.warn({ txHash }, "CreatorCoinCreated has zero coin address, skipping");
      return null;
    }

    const startBlock = BigInt(event.block_number ?? 0);

    await upsertCoin(prisma, {
      chain: "STARKNET",
      contractAddress: coinAddress,
      service: "creator-coin",
      name,
      symbol,
      totalSupply,

      creator: owner,
      startBlock,
    });

    log.info({ coinAddress, owner, name, symbol }, "Creator Coin indexed");
    return coinAddress;
  } catch (err) {
    log.error({ err, txHash }, "handleCreatorCoinCreated failed");
    throw err;
  }
}

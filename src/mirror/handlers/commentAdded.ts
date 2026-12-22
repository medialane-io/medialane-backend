import prisma from "../../db/client.js";
import { NFTCommentsABI } from "@medialane/sdk/starknet";
import { eventDecoder, field } from "../../utils/abi.js";
import { createLogger } from "../../utils/logger.js";
import type { RawStarknetEvent } from "../../types/starknet.js";

const decode = eventDecoder(NFTCommentsABI);

const log = createLogger("mirror:commentAdded");

export async function handleCommentAdded(
  event: RawStarknetEvent,
  txHash: string,
  logIndex: number
): Promise<void> {
  try {
    const e = decode(event);
    if (e?.name !== "CommentAdded") {
      log.warn({ txHash, logIndex }, "CommentAdded could not be decoded — skipping");
      return;
    }
    const nftContract = field.address(e.fields.nft_contract);
    const tokenId = field.number(e.fields.token_id);
    const author = field.address(e.fields.author);

    const tokenExists = await prisma.token.findUnique({
      where: { chain_contractAddress_tokenId: { chain: "STARKNET", contractAddress: nftContract, tokenId } },
      select: { id: true },
    });
    if (!tokenExists) {
      log.debug({ txHash, nftContract, tokenId }, "Comment skipped — token not indexed");
      return;
    }

    const blockTimestamp = BigInt(e.fields.timestamp as bigint);
    const content = e.fields.content as string;

    const MAX_COMMENT_BYTES = 4096;
    if (Buffer.byteLength(content, "utf8") > MAX_COMMENT_BYTES) {
      log.warn({ txHash, logIndex }, "Comment exceeds size limit — skipping");
      return;
    }

    const sanitized = content.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "").trim();
    if (!sanitized) return;

    await prisma.comment.upsert({
      where: { txHash_logIndex: { txHash, logIndex } },
      create: {
        chain: "STARKNET",
        contractAddress: nftContract,
        tokenId,
        author,
        content: sanitized,
        txHash,
        blockNumber: BigInt(event.block_number ?? 0),
        blockTimestamp,
        logIndex,
      },
      update: {},
    });

    log.debug({ txHash, nftContract, tokenId, author }, "Comment indexed");
  } catch (err) {
    log.error({ err, txHash, logIndex }, "handleCommentAdded failed");
    throw err;
  }
}

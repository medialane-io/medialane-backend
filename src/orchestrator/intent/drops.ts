import type { IntentParamsByKind } from "@medialane/sdk";
import type { DropOnchain } from "@medialane/sdk/starknet";
import { IDENTITY_SCHEME, normalizeIdentityValue } from "../../utils/identity.js";
import { resolveRecipientWallets } from "../../utils/recipientWallets.js";
import { normalizeAddress } from "../../utils/starknet.js";
import { chainReaders } from "./readers.js";
import { IntentRefusal } from "./refusal.js";
import { sdkIntent } from "./sdkIntent.js";

export async function buildDropManageIntent(
  body: IntentParamsByKind["drop-manage"],
  read: (collection: string) => Promise<DropOnchain> = chainReaders.dropOf,
) {
  const built = await sdkIntent("drop-manage")(body);
  const drop = await read(body.collection);
  if (normalizeAddress("STARKNET", body.owner) !== drop.organizer) throw new IntentRefusal("Only the drop's organizer can manage it");
  if (body.action === "issue" && drop.maxSupply !== 0n && drop.totalMinted + BigInt(body.quantity!) > drop.maxSupply) {
    throw new IntentRefusal("Not enough supply left");
  }
  return built;
}

type EmailWalletFinder = (email: string) => Promise<string | null>;

const emailWallet: EmailWalletFinder = async (email) =>
  (await resolveRecipientWallets("STARKNET", [email]))[0]?.walletAddress ?? null;

export async function buildPopManageIntent(
  body: IntentParamsByKind["pop-manage"],
  _ctx?: unknown,
  walletOf: EmailWalletFinder = emailWallet,
) {
  if (!body.recipient?.includes("@")) return sdkIntent("pop-manage")(body);
  const recipient = await walletOf(normalizeIdentityValue(IDENTITY_SCHEME.EMAIL, body.recipient));
  if (!recipient) throw new IntentRefusal("This recipient has no wallet yet. Prepare it with /v1/business/provisioning first.");
  return sdkIntent("pop-manage")({ ...body, recipient });
}

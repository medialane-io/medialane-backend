import { z } from "zod";

const envSchema = z.object({
  DATABASE_URL: z.url(),
  ALCHEMY_RPC_URL: z.url(),

  STARKNET_RPC_FALLBACK_URL: z.url().optional(),

  ALCHEMY_API_KEY: z.string().default(""),

  STARKNET_USDC_CONTRACT: z
    .string()
    .default("0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb"),

  STARKNET_X402_TREASURY: z
    .string()
    .default("0x064c51746dbcb7498cc6e4b8abfcacd60805c0762b0411bb0515c611b5ae8223"),
  STARKNET_MDLN_CONTRACT: z.string().default(""),

  CREATOR_COIN_START_BLOCK: z.coerce.number().default(10474544),

  INDEXER_START_BLOCK: z.coerce.number().default(9196722),
  CREATOR_COIN_POLL_INTERVAL_MS: z.coerce.number().default(300000),

  LAUNCHPAD_POLL_INTERVAL_MS: z.coerce.number().default(300000),
  PINATA_JWT: z.string().default(""),
  PINATA_GATEWAY: z.string().default("gateway.pinata.cloud"),
  PORT: z.coerce.number().default(3000),

  HMAC_KEY: z.string().min(32, "HMAC_KEY must be at least 32 characters"),
  SIWS_SECRET: z.string().min(32),
  PROVISIONING_SECRET: z.string().default(""),
  GUARDIAN_SECRET: z.string().default(""),
  CORS_ORIGINS: z
    .string()
    .default("https://medialane.io,https://www.medialane.io,https://starknet.medialane.io,https://accounts.medialane.io,https://api.medialane.io,https://services.medialane.io,https://medialane.xyz,https://mediolano.app,http://localhost:3000,http://localhost:3001"),
  INDEXER_POLL_INTERVAL_MS: z.coerce.number().default(30000),
  INDEXER_BLOCK_BATCH_SIZE: z.coerce.number().default(500),

  INDEXER_CONFIRMATION_BLOCKS: z.coerce.number().min(0).default(2),
  TRANSFER_POLL_INTERVAL_MS: z.coerce.number().default(300_000),
  LOG_LEVEL: z
    .enum(["trace", "debug", "info", "warn", "error", "fatal"])
    .default("info"),
  MAIL_RELAY_SECRET: z.string().default(""),
  IO_APP_URL: z.string().default("https://medialane.io").transform((url) => url.replace(/\/$/, "")),
  CREDIT_ORDERS_EMAIL: z.union([z.literal(""), z.email()]).default(""),
  PIX_KEY: z.string().max(77).default(""),
  PIX_NAME: z.string().default(""),
  PIX_CITY: z.string().default(""),
  MAIL_RELAY_URL: z.string().default("").transform((url) => url.replace(/\/$/, "")),
});

function parseEnv() {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    console.error("Invalid environment variables:");
    console.error(z.flattenError(result.error).fieldErrors);
    process.exit(1);
  }
  return result.data;
}

export const env = parseEnv();
export type Env = typeof env;

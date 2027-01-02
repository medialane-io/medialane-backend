import { Hono } from "hono";
import type { AppEnv } from "../types/hono.js";
import { corsMiddleware } from "./middleware/cors.js";
import { requestIdMiddleware } from "./middleware/requestId.js";
import { loggerMiddleware } from "./middleware/logger.js";
import { apiKeyGate } from "./middleware/apiKeyGate.js";
import { renderError } from "./http/errors.js";
import health from "./routes/health.js";
import orders from "./routes/orders.js";
import tokens from "./routes/tokens.js";
import collections from "./routes/collections.js";
import txSync from "./routes/tx-sync.js";
import activities from "./routes/activities.js";
import intents from "./routes/intents/index.js";
import metadata from "./routes/metadata.js";
import prices from "./routes/prices.js";
import search from "./routes/search.js";
import portal from "./routes/portal.js";
import deposits from "./routes/deposits.js";
import { businessProvisioningRoutes } from "./routes/business-provisioning.js";
import { issuanceRoutes } from "./routes/issuance.js";
import { walletActivityRoutes } from "./routes/wallet-activity.js";
import usernameClaims from "./routes/username-claims.js";
import collectionSlugClaims from "./routes/collection-slug-claims.js";
import users from "./routes/users.js";
import profiles from "./routes/profiles.js";
import { accountsRoutes } from "./routes/accounts.js";
import stats from "./routes/stats.js";
import { events } from "./routes/events.js";
import reports from "./routes/reports.js";
import remixOffers from "./routes/remix-offers.js";
import tickets from "./routes/tickets-onchain.js";
import club from "./routes/club-onchain.js";
import rpcProxy from "./routes/rpc.js";
import paymasterProxy from "./routes/paymaster.js";
import privateSubscriptions from "./routes/private-subscriptions.js";
import swapProxy from "./routes/swap.js";
import coins from "./routes/coins.js";
import chainReads from "./routes/chain-reads.js";
import drops from "./routes/drops.js";
import passports from "./routes/passports.js";
import siws from "./routes/siws.js";
import { authEmail } from "./routes/auth-email.js";
import { rewards } from "./routes/rewards.js";
import sponsorship from "./routes/sponsorship.js";
import { x402Discovery } from "./routes/x402.js";

export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use("*", corsMiddleware);
  app.use("*", requestIdMiddleware);
  app.use("*", loggerMiddleware);

  app.route("/health", health);


  app.route("/", x402Discovery);

  app.use("/v1/*", ...apiKeyGate);

  app.route("/v1/wallet-activity", walletActivityRoutes);
  app.route("/v1/business/provisioning", businessProvisioningRoutes);
  app.route("/v1/business/issuance", issuanceRoutes);
  app.route("/v1/username-claims", usernameClaims);
  app.route("/v1/collection-slug-claims", collectionSlugClaims);
  app.route("/v1/users", users);
  app.route("/v1/remix-offers", remixOffers);

  app.route("/v1/auth/siws", siws);
  app.route("/v1/auth/email", authEmail);

  app.route("/v1/portal", portal);
  app.route("/v1/deposits", deposits);

  app.route("/v1/orders", orders);
  app.route("/v1/tokens", tokens);
  app.route("/v1", profiles);
  app.route("/v1/accounts", accountsRoutes);
  app.route("/v1/collections", collections);
  app.route("/v1/tx/sync", txSync);
  app.route("/v1", chainReads);
  app.route("/v1/coins", coins);
  app.route("/v1/activities", activities);
  app.route("/v1/intents", intents);
  app.route("/v1/metadata", metadata);
  app.route("/v1/prices", prices);
  app.route("/v1/search", search);
  app.route("/v1/stats", stats);
  app.route("/v1/events", events);
  app.route("/v1/reports", reports);
  app.route("/v1/tickets", tickets);
  app.route("/v1/club", club);
  app.route("/v1/drops", drops);
  app.route("/v1/passports", passports);
  app.route("/v1/rpc", rpcProxy());
  app.route("/v1/paymaster", paymasterProxy());
  app.route("/v1/swap", swapProxy());
  app.route("/v1/sponsorship", sponsorship);
  app.route("/v1/private-subscriptions", privateSubscriptions);
  app.route("/v1/rewards", rewards);

  app.notFound((c) => c.json({ error: "Not found" }, 404));

  app.onError(renderError);

  return app;
}

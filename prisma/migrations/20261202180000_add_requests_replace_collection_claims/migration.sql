ALTER TABLE "Collection" DROP COLUMN "claimedBy";

DROP TABLE "ClaimChallenge";

CREATE TABLE "CollectionAddRequest" (
    "id" TEXT NOT NULL,
    "chain" "Chain" NOT NULL DEFAULT 'STARKNET',
    "contractAddress" TEXT NOT NULL,
    "standard" "TokenStandard" NOT NULL,
    "requestCount" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CollectionAddRequest_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CollectionAddRequest_chain_contractAddress_key" ON "CollectionAddRequest"("chain", "contractAddress");

SELECT "guard_record_table"('CollectionAddRequest');

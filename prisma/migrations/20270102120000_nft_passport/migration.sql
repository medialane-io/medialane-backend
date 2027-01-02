-- AlterEnum
ALTER TYPE "IntentType" ADD VALUE 'PASSPORT_MANAGE';

-- CreateTable
CREATE TABLE "Passport" (
    "chain" "Chain" NOT NULL DEFAULT 'STARKNET',
    "collectionAddress" TEXT NOT NULL,
    "passportId" TEXT NOT NULL,
    "organizer" TEXT NOT NULL,
    "required" INTEGER NOT NULL,
    "stamps" TEXT[],
    "createdBlock" BIGINT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Passport_pkey" PRIMARY KEY ("chain","collectionAddress")
);

-- CreateIndex
CREATE INDEX "Passport_chain_organizer_idx" ON "Passport"("chain", "organizer");

-- AddForeignKey
ALTER TABLE "Passport" ADD CONSTRAINT "Passport_chain_collectionAddress_fkey" FOREIGN KEY ("chain", "collectionAddress") REFERENCES "Collection"("chain", "contractAddress") ON DELETE RESTRICT ON UPDATE CASCADE;

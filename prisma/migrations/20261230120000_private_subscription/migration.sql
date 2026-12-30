-- CreateTable
CREATE TABLE "PrivateSubscription" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "image" TEXT,
    "contentTitle" TEXT,
    "contentUrl" TEXT NOT NULL,
    "price" BIGINT NOT NULL,
    "periodDays" INTEGER NOT NULL,
    "receivingAddress" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PrivateSubscription_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PrivateSubscription_receivingAddress_key" ON "PrivateSubscription"("receivingAddress");

-- CreateIndex
CREATE INDEX "PrivateSubscription_accountId_idx" ON "PrivateSubscription"("accountId");

-- AddForeignKey
ALTER TABLE "PrivateSubscription" ADD CONSTRAINT "PrivateSubscription_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Records are never deleted.
SELECT "guard_record_table"('PrivateSubscription');

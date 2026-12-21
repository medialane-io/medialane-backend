-- Registry events name a collection by its id within a service; this finds it without scanning the service's collections.
CREATE INDEX "Collection_chain_service_collectionId_idx" ON "Collection"("chain", "service", "collectionId");

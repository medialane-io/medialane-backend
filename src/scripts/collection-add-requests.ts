import prisma from "../db/client.js";

export async function pendingAddRequests() {
  const [requests, indexed] = await Promise.all([
    prisma.collectionAddRequest.findMany({ orderBy: [{ requestCount: "desc" }, { updatedAt: "desc" }] }),
    prisma.collection.findMany({ select: { chain: true, contractAddress: true } }),
  ]);
  const known = new Set(indexed.map((c) => `${c.chain}:${c.contractAddress}`));
  return requests.filter((r) => !known.has(`${r.chain}:${r.contractAddress}`));
}

if (import.meta.main) {
  const pending = await pendingAddRequests();
  if (pending.length === 0) console.log("No pending requests.");
  for (const r of pending) {
    console.log(`${r.contractAddress}  ${r.standard}  requests=${r.requestCount}  first=${r.createdAt.toISOString().slice(0, 10)}  last=${r.updatedAt.toISOString().slice(0, 10)}`);
  }
  await prisma.$disconnect();
}

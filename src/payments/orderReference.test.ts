import { expect, test } from "bun:test";
import { newOrderReference, orderReferenceIn } from "./orderReference";

test("a new reference is found in the reason that carries it", () => {
  const reference = newOrderReference();
  expect(reference).toHaveLength(10);
  expect(orderReferenceIn(`Pix ${reference} (by ops)`)).toBe(reference);
});

test("a reason without a reference has none", () => {
  for (const reason of ["credits for the io app", "MLAB12", "XMLAB23CD34", "MLAB23CD345"]) expect(orderReferenceIn(reason)).toBeNull();
});

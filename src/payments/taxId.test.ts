import { expect, test } from "bun:test";
import { normalizeTaxId } from "./taxId";

test.each([
  ["529.982.247-25", "52998224725"],
  ["11.222.333/0001-81", "11222333000181"],
  ["12.abc.345/01de-35", "12ABC34501DE35"],
])("accepts %s", (raw, normalized) => {
  expect(normalizeTaxId(raw)).toBe(normalized);
});

test.each(["529.982.247-24", "11.222.333/0001-82", "12.ABC.345/01DE-36", "111.111.111-11", "00000000000000", "123", ""])(
  "refuses %s",
  (raw) => {
    expect(normalizeTaxId(raw)).toBeNull();
  },
);

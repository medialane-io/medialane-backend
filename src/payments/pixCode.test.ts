import { expect, test } from "bun:test";
import { crc16, pixCode } from "./pixCode";

const receiver = { key: "123e4567-e12b-12d1-a456-426655440000", name: "Fulano de Tal", city: "BRASILIA" };

test("crc16 matches the CRC-16/CCITT-FALSE check value", () => {
  expect(crc16("123456789")).toBe("29B1");
});

test("without amount and reference, equals the central bank's published example", () => {
  expect(pixCode(receiver)).toBe(
    "00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-4266554400005204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***63041D3D",
  );
});

test("carries the amount in reais and the reference", () => {
  const code = pixCode(receiver, { centavos: 28346, reference: "MLAB12CD34" });
  expect(code).toContain("5406283.46");
  expect(code).toContain("62140510MLAB12CD34");
  expect(code.slice(-4)).toBe(crc16(code.slice(0, -4)));
});

test("name and city lose accents and are cut to the size the standard allows", () => {
  const code = pixCode({ ...receiver, name: "Ação Digital Serviços de Tecnologia", city: "São Paulo" });
  expect(code).toContain("5925Acao Digital Servicos de ");
  expect(code).toContain("6009Sao Paulo");
});

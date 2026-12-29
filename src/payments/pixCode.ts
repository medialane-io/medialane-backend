export interface PixReceiver {
  key: string;
  name: string;
  city: string;
}

const field = (id: string, value: string): string => `${id}${String(value.length).padStart(2, "0")}${value}`;

const ascii = (value: string, max: number): string =>
  value.normalize("NFD").replace(/[^\x20-\x7e]/g, "").slice(0, max);

export function crc16(value: string): string {
  let crc = 0xffff;
  for (const byte of Buffer.from(value, "utf8")) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

export function pixCode(receiver: PixReceiver, charge?: { centavos: number; reference: string }): string {
  const payload = [
    field("00", "01"),
    field("26", field("00", "br.gov.bcb.pix") + field("01", receiver.key)),
    field("52", "0000"),
    field("53", "986"),
    charge ? field("54", (charge.centavos / 100).toFixed(2)) : "",
    field("58", "BR"),
    field("59", ascii(receiver.name, 25)),
    field("60", ascii(receiver.city, 15)),
    field("62", field("05", charge?.reference ?? "***")),
    "6304",
  ].join("");
  return payload + crc16(payload);
}

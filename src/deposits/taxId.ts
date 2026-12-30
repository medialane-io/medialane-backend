function checkDigit(body: string, highestWeight: number): number {
  let weight = 2;
  let sum = 0;
  for (let i = body.length - 1; i >= 0; i--) {
    sum += (body.charCodeAt(i) - 48) * weight;
    weight = weight === highestWeight ? 2 : weight + 1;
  }
  const rest = sum % 11;
  return rest < 2 ? 0 : 11 - rest;
}

function hasValidCheckDigits(id: string, highestWeight: number): boolean {
  const body = id.slice(0, -2);
  const first = checkDigit(body, highestWeight);
  return id.endsWith(`${first}${checkDigit(`${body}${first}`, highestWeight)}`);
}

export function normalizeTaxId(raw: string): string | null {
  const id = raw.replace(/[\s./-]/g, "").toUpperCase();
  if (/^(.)\1*$/.test(id)) return null;
  if (/^\d{11}$/.test(id)) return hasValidCheckDigits(id, 11) ? id : null;
  if (/^[A-Z\d]{12}\d{2}$/.test(id)) return hasValidCheckDigits(id, 9) ? id : null;
  return null;
}

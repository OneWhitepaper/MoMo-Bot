const decimal = (value: string) => typeof value === "string" && value.length <= 256 && /^-?\d+(?:\.\d+)?$/.test(value);

export function momoWalletBalance(remaining: string, quotaPerUnit: string): string | null {
  if (!decimal(remaining) || !decimal(quotaPerUnit)) return null;
  const [whole, fraction = ""] = remaining.split("."), [unit, unitFraction = ""] = quotaPerUnit.split(".");
  let numerator = BigInt(whole + fraction) * 10n ** BigInt(unitFraction.length);
  const denominator = BigInt(unit + unitFraction) * 10n ** BigInt(fraction.length);
  if (denominator <= 0n) return null;
  const sign = numerator < 0n ? "-" : "";
  if (numerator < 0n) numerator = -numerator;
  const integer = numerator / denominator;
  let remainder = numerator % denominator, digits = "";
  while (remainder && digits.length < 30) {
    remainder *= 10n; digits += (remainder / denominator).toString(); remainder %= denominator;
  }
  return remainder ? `${remaining} / ${quotaPerUnit}` : `${sign}${integer}${digits ? `.${digits}` : ""}`;
}

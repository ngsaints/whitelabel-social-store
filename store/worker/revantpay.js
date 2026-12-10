import { hmac, equal } from "./security.js";

export async function revant(config, path, method = "GET", body, idempotencyKey) {
  const response = await fetch("https://api.revantpay.com/v1" + path, {
    method,
    headers: {
      "x-api-key": config.revantApiKey,
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json();
  if (!response.ok) throw Error("Provedor de pagamento indisponível");
  return data;
}

export async function verifyRevantSignature(secret, header, raw) {
  if (!secret || !header) return false;
  const parts = String(header)
    .split(",")
    .map((p) => {
      const idx = p.indexOf("=");
      return idx === -1
        ? [p.trim(), ""]
        : [p.slice(0, idx).trim(), p.slice(idx + 1).trim()];
    });
  const timestamp = parts.find((p) => p[0] === "t")?.[1];
  const signatures = parts.filter((p) => p[0] === "v1").map((p) => p[1]);
  if (
    !/^\d+$/.test(timestamp || "") ||
    Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
    !signatures.length
  )
    return false;
  const expected = await hmac(secret, timestamp + "." + raw);
  return signatures.some(
    (sig) => /^[a-f0-9]{64}$/i.test(sig) && equal(expected, sig.toLowerCase()),
  );
}

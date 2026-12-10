import {
  stripeCheckout,
  reconcileStripe,
  stripeWebhook,
  registerStripeWebhook,
  safeStripeUrl,
} from "./stripe.js";
import { revant, verifyRevantSignature } from "./revantpay.js";
import { fulfillOrder } from "./fulfillment.js";
import { paymentMethods } from "./gateways.js";
import { sql } from "./turso.js";
import { settings } from "./settings.js";
import { digest, session, seal, unseal } from "./security.js";
import { catalog } from "./catalog.js";
import { rateLimit, clientIp, tooMany } from "./limits.js";
const reply = (data, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
async function getOrder(env, id) {
  const data = await sql(env, "SELECT * FROM orders WHERE id=?", [id]);
  return data.rows.length
    ? Object.fromEntries(
        data.cols.map((c, i) => [c.name, data.rows[0][i].value]),
      )
    : null;
}
function validCpf(value) {
  if (!/^\d{11}$/.test(value) || /^(\d)\1+$/.test(value)) return false;
  for (let n = 9; n < 11; n++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += Number(value[i]) * (n + 1 - i);
    let check = (sum * 10) % 11;
    if (check === 10) check = 0;
    if (check !== Number(value[n])) return false;
  }
  return true;
}
export async function paymentApi(request, env) {
  const path = new URL(request.url).pathname;
  try {
    const config = await settings(env);
    if (path === "/api/webhooks/stripe")
      return await stripeWebhook(request, env, config);
    if (path === "/api/admin/stripe/webhook")
      return await registerStripeWebhook(request, env, config);
    if (path === "/api/admin/revant/test") {
      const auth = await session(request, env);
      if (!auth || auth.email !== config.adminEmail)
        return reply({ error: "Faça login." }, 401);
      if (
        request.method !== "POST" ||
        request.headers.get("origin") !== new URL(request.url).origin
      )
        return reply({ error: "Origem inválida." }, 403);
      if (!config.revantApiKey)
        return reply(
          { error: "Salve a chave API da Revant Pay antes de testar o webhook." },
          400,
        );
      if (new URL(request.url).protocol !== "https:")
        return reply(
          { error: "O teste do webhook exige uma URL pública HTTPS." },
          400,
        );
      const result = await revant(config, "/webhooks/test", "POST", {
        webhook_url: new URL(request.url).origin + "/api/webhooks/revantpay",
      });
      return reply({ ok: Boolean(result.ok), status: result.status ?? null });
    }
    if (path === "/api/webhooks/revantpay") {
      if (request.method !== "POST")
        return reply({ error: "Método inválido" }, 405);
      const raw = await request.text();
      if (raw.length > 50000) return reply({}, 413);
      const signature = request.headers.get("X-Revantpay-Signature") || "";
      if (
        !(await verifyRevantSignature(
          config.revantWebhookSecret,
          signature,
          raw,
        ))
      )
        return reply({ error: "Assinatura inválida" }, 401);
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        return reply({ ok: true });
      }
      if (
        payload?.event &&
        ![
          "charge.paid",
          "charge.approved",
          "charge.refunded",
          "charge.failed",
          "charge.expired",
          "charge.cancelled",
          "charge.canceled",
        ].includes(payload.event)
      )
        return reply({ ok: true });
      const chargeId =
        payload?.data?.charge_id ||
        payload?.data?.id ||
        payload?.charge_id ||
        payload?.charge?.id ||
        payload?.id ||
        "";
      const externalId =
        payload?.data?.external_id ||
        payload?.charge?.external_id ||
        payload?.external_id ||
        "";
      let found = null;
      if (typeof chargeId === "string" && chargeId)
        found = await sql(
          env,
          "SELECT id FROM orders WHERE payment_id=? AND payment_provider='revantpay'",
          [chargeId],
        );
      if ((!found || !found.rows.length) && typeof externalId === "string" && externalId)
        found = await sql(
          env,
          "SELECT id FROM orders WHERE id=? AND payment_provider='revantpay'",
          [externalId],
        );
      if (!found || !found.rows.length) return reply({ ok: true });
      const order = await getOrder(env, found.rows[0][0].value);
      if (!order || !order.payment_id) return reply({ ok: true });
      await reconcile(env, config, order);
      return reply({ ok: true });
    }
    const token = (request.headers.get("authorization") || "").replace(
      /^Bearer /,
      "",
    );
    if (!/^[a-f0-9-]{36}$/.test(token))
      return reply({ error: "Sessão inválida." }, 401);
    const owner = await digest(token);
    if (path === "/api/checkout" && request.method === "POST") {
      if (request.headers.get("origin") !== new URL(request.url).origin)
        return reply({ error: "Origem inválida." }, 403);

      const b = await request.json();
      const gateway = b.gateway || "revantpay";
      if (!["revantpay", "stripe"].includes(gateway))
        return reply({ error: "Meio de pagamento inválido." }, 400);
      if (!/^[a-f0-9-]{36}$/.test(b.id || ""))
        return reply({ error: "Identificador inválido" }, 400);
      let order = await getOrder(env, b.id);
      if (order) {
        if (order.owner !== owner)
          return reply({ error: "Pedido não encontrado" }, 404);
        return await checkoutReply(
          env,
          config,
          order,
          new URL(request.url).origin,
        );
      }
      if (
        !config.salesEnabled ||
        !config.smmKey ||
        !paymentMethods(config).includes(gateway)
      )
        return reply(
          { error: "Este meio de pagamento não está disponível." },
          503,
        );
      if (!(await rateLimit(env, "checkout-ip", clientIp(request), 20, 3600000)))
        return tooMany();
      const services = await catalog(config),
        service = services.find((s) => String(s.service) === String(b.service));
      const quantity = Number(b.quantity);
      let link;
      try {
        link = new URL(b.link);
      } catch {
        return reply({ error: "Link inválido." }, 400);
      }
      const cpf = String(b.cpf || "").replace(/\D/g, "");
      if (
        !service ||
        !Number.isInteger(quantity) ||
        quantity < Number(service.min) ||
        quantity > Number(service.max) ||
        !["https:", "http:"].includes(link.protocol) ||
        link.href.length > 2000 ||
        typeof b.name !== "string" ||
        b.name.trim().length < 3 ||
        b.name.length > 150 ||
        (gateway === "revantpay" && !validCpf(cpf)) ||
        !/^\S+@\S+\.\S+$/.test(b.email || "")
      )
        return reply(
          { error: "Confira serviço, quantidade e dados do comprador." },
          400,
        );
      const amount = Math.ceil(
        (Math.round(Number(service.rate) * 100) * quantity) / 1000,
      );
      const minAmount = gateway === "revantpay" ? 300 : 100;
      if (amount < minAmount || amount > 1000000)
        return reply(
          {
            error:
              gateway === "revantpay"
                ? "Valor do pedido fora do limite permitido para Pix (R$ 3,00 a R$ 10.000)."
                : "Valor do pedido fora do limite permitido (R$ 1 a R$ 10.000).",
          },
          400,
        );
      const recent = await sql(
        env,
        "SELECT COUNT(*) FROM orders WHERE owner=? AND created_at>datetime('now','-1 hour')",
        [owner],
      );
      if (Number(recent.rows[0][0].value) >= 10)
        return reply({ error: "Limite de pedidos atingido. Aguarde." }, 429);
      const customer = await seal(env, {
        name: b.name.trim(),
        email: b.email,
        cpf: gateway === "revantpay" ? cpf : "",
        locale: b.locale === "en" ? "en" : "pt",
        link: link.href,
      });
      await sql(
        env,
        "INSERT OR IGNORE INTO orders(id,owner,service_id,service_name,quantity,amount,status,customer,payment_provider,created_at) VALUES(?,?,?,?,?,?,'creating',?,?,datetime('now'))",
        [
          b.id,
          owner,
          service.service,
          service.name,
          quantity,
          amount,
          customer,
          gateway,
        ],
      );
      order = await getOrder(env, b.id);
      if (order.owner !== owner)
        return reply({ error: "Pedido não encontrado" }, 404);
      return await checkoutReply(
        env,
        config,
        order,
        new URL(request.url).origin,
      );
    }
    if (path.startsWith("/api/orders/") && request.method === "GET") {
      const order = await getOrder(env, path.split("/").pop());
      if (!order || order.owner !== owner)
        return reply({ error: "Pedido não encontrado" }, 404);
      if (
        order.payment_id &&
        ![
          "submitted",
          "fulfillment_unknown",
          "refunded",
          "chargedback",
        ].includes(order.status)
      ) {
        // Legacy 'uvvipay' orders are not reconciled; only return their stored status.
        if (order.payment_provider === "stripe")
          await reconcileStripe(env, config, order);
        else if (order.payment_provider === "revantpay")
          await reconcile(env, config, order);
      }
      const current = await getOrder(env, order.id);
      return reply({
        id: current.id,
        status: current.status,
        amount: Number(current.amount),
        gateway: current.payment_provider,
        checkoutUrl:
          current.payment_provider === "stripe"
            ? safeStripeUrl(current.checkout_url)
            : null,
        pix: current.pix || "",
        providerOrder: current.provider_order || null,
      });
    }
    return reply({ error: "Não encontrado" }, 404);
  } catch {
    if (path === "/api/admin/revant/test")
      return reply(
        {
          error:
            "Não foi possível testar o webhook. Confira a API Key e se a loja está acessível por HTTPS.",
        },
        503,
      );
    if(path.startsWith('/api/admin/'))return reply({error:'Não foi possível registrar o webhook. Confira credenciais, permissões e URL pública HTTPS.'},503);
    return reply(
      {
        error:
          "Não foi possível concluir. Consulte o mesmo pedido antes de tentar novamente.",
      },
      503,
    );
  }
}
async function checkoutReply(env, config, order, origin) {
  if (order.payment_provider === "stripe")
    return stripeCheckout(env, config, order, origin);
  if (order.payment_id)
    return reply({
      id: order.id,
      gateway: order.payment_provider,
      status: order.status,
      amount: Number(order.amount),
      pix: order.pix || "",
    });
  if (order.payment_provider !== "revantpay")
    return reply({ error: "Este meio de pagamento não está disponível." }, 400);
  const c = await unseal(env, order.customer);
  const data = await revant(
    config,
    "/charges/pix",
    "POST",
    {
      amount: Number(order.amount) / 100,
      description: order.service_name,
      customer_name: c.name,
      customer_email: c.email,
      customer_cpf: c.cpf,
      external_id: order.id,
      webhook_url: origin + "/api/webhooks/revantpay",
      metadata: { order_id: order.id },
    },
    order.id,
  );
  const chargeId = data.charge_id || data.id;
  const qrCode = data.pix?.qr_code;
  if (
    !chargeId ||
    Math.round(Number(data.amount) * 100) !== Number(order.amount) ||
    typeof qrCode !== "string" ||
    !qrCode.trim() ||
    (data.external_id !== undefined &&
      data.external_id !== null &&
      data.external_id !== order.id)
  )
    throw Error("Resposta inválida");
  await sql(
    env,
    "UPDATE orders SET payment_id=?,pix=?,status='waiting_payment' WHERE id=? AND payment_id IS NULL",
    [chargeId, qrCode, order.id],
  );
  return reply({
    id: order.id,
    gateway: "revantpay",
    status: "waiting_payment",
    amount: Number(order.amount),
    pix: qrCode,
  });
}
async function reconcile(env, config, order) {
  const payment = await revant(
    config,
    "/charges/" + encodeURIComponent(order.payment_id),
  );
  const paymentId = payment.charge_id || payment.id;
  if (
    paymentId !== order.payment_id ||
    payment.external_id !== order.id ||
    Math.round(Number(payment.amount) * 100) !== Number(order.amount) ||
    (payment.method !== undefined &&
      payment.method !== null &&
      payment.method !== "pix")
  )
    throw Error("Pagamento divergente");
  if (["cancelled", "refunded", "failed", "expired"].includes(payment.status)) {
    const nextStatus = payment.status === "failed" ? "refused" : payment.status;
    await sql(env, "UPDATE orders SET status=? WHERE id=?", [
      nextStatus,
      order.id,
    ]);
    return;
  }
  if (payment.status !== "approved" && payment.status !== "paid") return;
  await fulfillOrder(env, config, order);
}

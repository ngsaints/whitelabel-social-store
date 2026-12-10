import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { schema } from "../worker/schema.js";
import app from "../worker/index.js";
import { settings, saveSettings } from "../worker/settings.js";
import { hmac } from "../worker/security.js";
import { adminPage } from "../worker/admin-page.js";
import { checkoutHtml } from "../worker/checkout-page.js";
test("scripts de interface compilam e configuração pública não injeta HTML", async () => {
  const response = await app.fetch(new Request("https://store.test"), {
    STORE_NAME: "</script><script>alert(1)</script>",
  });
  const html = await response.text();
  assert.ok(!html.includes('const BRAND={"name":"</script>'));
  for (const document of [html, adminPage, checkoutHtml])
    for (const match of document.matchAll(/<script>([\s\S]*?)<\/script>/g))
      assert.doesNotThrow(() => new Function(match[1]));
});
test("instalação, segredos, OTP, Pix e webhook idempotente", async () => {
  const db = new DatabaseSync(":memory:");
  schema.forEach((s) => db.exec(s));
  const env = {
    TURSO_DATABASE_URL: "libsql://test.turso.io",
    TURSO_AUTH_TOKEN: "test",
    APP_ENCRYPTION_KEY: "test-encryption-key-with-at-least-32-chars",
    SETUP_TOKEN: "test-setup-token-with-at-least-32-chars",
  };
  const original = globalThis.fetch;
  let code = "",
    paid = false,
    mismatchAmount = false,
    mismatchExternalId = false,
    submissions = 0,
    paymentCalls = 0,
    revantGetCalls = 0;
  const payments = new Map();
  let providerFails = false;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes("test.turso.io")) {
      const stmt = JSON.parse(options.body).requests[0].stmt;
      const prepared = db.prepare(stmt.sql);
      const columns = prepared.columns();
      const args = stmt.args.map((v) => v.value);
      let rows = [],
        count = 0;
      if (columns.length) {
        rows = prepared.all(...args);
        count = rows.length;
      } else count = Number(prepared.run(...args).changes);
      return Response.json({
        results: [
          {
            type: "ok",
            response: {
              result: {
                cols: columns.map((c) => ({ name: c.name })),
                rows: rows.map((r) =>
                  columns.map((c) => ({
                    type: r[c.name] === null ? "null" : "text",
                    value: r[c.name] === null ? null : String(r[c.name]),
                  })),
                ),
                affected_row_count: count,
              },
            },
          },
        ],
      });
    }
    if (u.includes("api.resend.com")) {
      code = JSON.parse(options.body).text.match(/\d{6}/)[0];
      return Response.json({ id: "email-test" });
    }
    if (u.includes("smmhype.com")) {
      const p = new URLSearchParams(options.body);
      if (p.get("action") === "services")
        return Response.json([
          {
            service: 1,
            name: "Seguidores",
            category: "Instagram",
            type: "Default",
            rate: "10",
            min: "100",
            max: "10000",
          },
          {
            service: 2,
            name: "Curtidas",
            category: "Instagram",
            type: "Default",
            rate: "2",
            min: "100",
            max: "10000",
          },
        ]);
      submissions++;
      if (providerFails) throw Error("Timeout");
      return Response.json({ order: 12345 });
    }
    if (u === "https://api.revantpay.com/v1/webhooks/test") {
      assert.equal(options.headers["x-api-key"], "rpay_test_secret_key");
      const body = JSON.parse(options.body);
      assert.equal(
        body.webhook_url,
        "https://store.test/api/webhooks/revantpay",
      );
      return Response.json({ ok: true, status: 200, response: '{"ok":true}' });
    }
    if (u === "https://api.revantpay.com/v1/charges/pix") {
      assert.equal(options.headers["x-api-key"], "rpay_test_secret_key");
      assert.ok(options.headers["Idempotency-Key"]);
      paymentCalls++;
      const body = JSON.parse(options.body);
      assert.equal(
        body.webhook_url,
        "https://store.test/api/webhooks/revantpay",
      );
      assert.equal(body.metadata.order_id, body.external_id);
      const result = {
        charge_id: crypto.randomUUID(),
        external_id: body.external_id,
        status: "pending",
        amount: body.amount,
        method: "pix",
        pix: {
          qr_code: "000201-test",
          qr_code_base64: "data:image/png;base64,AA==",
          expires_at: "2030-01-01T00:00:00Z",
        },
      };
      payments.set(body.external_id, result);
      return Response.json(result);
    }
    if (u.startsWith("https://api.revantpay.com/v1/charges/")) {
      revantGetCalls++;
      const id = decodeURIComponent(u.split("/").pop());
      const p = [...payments.values()].find((item) => item.charge_id === id);
      return Response.json({
        charge_id: p.charge_id,
        external_id: mismatchExternalId ? "wrong-order-id" : p.external_id,
        status: paid ? "approved" : "pending",
        amount: mismatchAmount ? p.amount + 0.01 : p.amount,
        method: "pix",
        paid_at: paid ? "2026-12-10T12:00:00Z" : null,
      });
    }
    throw Error("Unexpected fetch " + u);
  };
  let cookie = "";
  const owner = crypto.randomUUID();
  async function req(path, method = "GET", body, extra = {}) {
    const headers = {
      Origin: "https://store.test",
      "Content-Type": "application/json",
      Cookie: cookie,
      ...extra,
    };
    const response = await app.fetch(
      new Request("https://store.test" + path, {
        method,
        headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      env,
    );
    return { response, data: await response.json() };
  }
  try {
    assert.equal((await req("/api/admin/settings")).response.status, 401);
    assert.equal(
      (
        await req("/api/admin/setup", "POST", {
          email: "admin@example.com",
          token: "wrong",
        })
      ).response.status,
      401,
    );
    const setup = await req("/api/admin/setup", "POST", {
      email: "admin@example.com",
      token: env.SETUP_TOKEN,
    });
    assert.equal(setup.response.status, 200);
    cookie = setup.response.headers.get("set-cookie").split(";")[0];
    assert.equal(
      (
        await req("/api/admin/setup", "POST", {
          email: "admin@example.com",
          token: env.SETUP_TOKEN,
        })
      ).response.status,
      409,
    );
    assert.equal(
      (
        await req("/api/admin/settings", "PUT", {
          revantApiKey: "invalid-prefix",
        })
      ).response.status,
      400,
    );
    assert.equal(
      (
        await req("/api/admin/settings", "PUT", {
          smmKey: "secret-smm",
          resendKey: "secret-resend",
          resendFrom: "Store <test@example.com>",
          revantApiKey: "rpay_test_secret_key",
          revantWebhookSecret: "revant_whsec_secret",
          exchangeRate: 5,
          markup: 100,
          currency: "USD",
        })
      ).response.status,
      200,
    );
    const masked = await req("/api/admin/settings");
    assert.equal(masked.data.smmKey, "");
    assert.equal(masked.data.smmKeyConfigured, true);
    assert.equal(masked.data.revantApiKey, "");
    assert.equal(masked.data.revantApiKeyConfigured, true);
    assert.equal(masked.data.revantWebhookSecret, "");
    assert.equal(masked.data.revantWebhookSecretConfigured, true);
    assert.equal(
      (
        await req("/api/admin/settings", "PUT", {
          logoData: "data:image/svg+xml;base64,PHN2Zz4=",
        })
      ).response.status,
      400,
    );
    const logo = "data:image/png;base64,iVBORw0KGgo=";
    assert.equal(
      (
        await req("/api/admin/settings", "PUT", {
          logoData: logo,
          name: "Loja Teste",
        })
      ).response.status,
      200,
    );
    assert.equal((await req("/api/admin/settings")).data.logoData, logo);
    const rendered = await app.fetch(new Request("https://store.test"), env);
    assert.ok((await rendered.text()).includes('"name":"Loja Teste"'));
    assert.ok(!JSON.stringify(masked.data).includes("secret-smm"));
    assert.ok(
      !db
        .prepare("SELECT value FROM settings WHERE key='store'")
        .get()
        .value.includes("secret-smm"),
    );
    const services = await req("/api/services");
    assert.equal(services.data.currency, "BRL");
    assert.equal(services.data.services[0].rate, "100.00");
    cookie = "";
    assert.equal(
      (await req("/api/admin/revant/test", "POST", {})).response.status,
      401,
    );
    assert.equal(
      (await req("/api/admin/otp/send", "POST", { email: "other@example.com" }))
        .response.status,
      200,
    );
    assert.equal(code, "", "nenhum código enviado a e-mail não autorizado");
    assert.equal(
      (await req("/api/admin/otp/send", "POST", { email: "admin@example.com" }))
        .response.status,
      200,
    );
    assert.equal(
      (await req("/api/admin/otp/send", "POST", { email: "admin@example.com" }))
        .response.status,
      429,
    );
    const login = await req("/api/admin/otp/verify", "POST", {
      email: "admin@example.com",
      code,
    });
    assert.equal(login.response.status, 200);
    cookie = login.response.headers.get("set-cookie").split(";")[0];
    assert.equal(
      (
        await req("/api/admin/otp/verify", "POST", {
          email: "admin@example.com",
          code,
        })
      ).response.status,
      401,
    );
    const testHook = await req("/api/admin/revant/test", "POST", {});
    assert.equal(testHook.response.status, 200);
    assert.deepEqual(testHook.data, { ok: true, status: 200 });
    await saveSettings(env, {
      ...(await settings(env)),
      salesEnabled: true,
    });
    assert.deepEqual((await req("/api/services")).data.paymentMethods, [
      "revantpay",
    ]);
    const id = crypto.randomUUID(),
      order = {
        id,
        service: 1,
        quantity: 100,
        link: "https://instagram.com/test",
        name: "Test Buyer",
        email: "buyer@example.com",
        cpf: "52998224725",
        amount: 1,
      };
    assert.equal(
      (
        await req(
          "/api/checkout",
          "POST",
          { ...order, id: crypto.randomUUID(), service: 2, quantity: 100 },
          { Authorization: "Bearer " + owner },
        )
      ).response.status,
      400,
    );
    let r = await req("/api/checkout", "POST", order, {
      Authorization: "Bearer " + owner,
    });
    assert.equal(r.response.status, 200);
    assert.equal(r.data.amount, 1000);
    assert.equal(r.data.pix, "000201-test");
    await req("/api/checkout", "POST", order, {
      Authorization: "Bearer " + owner,
    });
    assert.equal(paymentCalls, 1);
    assert.equal(
      (
        await req("/api/orders/" + id, "GET", null, {
          Authorization: "Bearer " + crypto.randomUUID(),
        })
      ).response.status,
      404,
    );
    const config = await settings(env),
      payment = payments.get(id);
    async function hook({
      rawBody = JSON.stringify({
        event: "charge.paid",
        data: { charge_id: payment.charge_id, external_id: id },
      }),
      age = 0,
      invalidSig = false,
    } = {}) {
      const ts = String(Math.floor(Date.now() / 1000) - age);
      const hexSig = invalidSig
        ? "0".repeat(64)
        : await hmac(config.revantWebhookSecret, ts + "." + rawBody);
      return app.fetch(
        new Request("https://store.test/api/webhooks/revantpay", {
          method: "POST",
          headers: {
            "X-Revantpay-Signature": "t=" + ts + ",v1=" + hexSig,
          },
          body: rawBody,
        }),
        env,
      );
    }
    assert.equal((await hook({ invalidSig: true })).status, 401);
    assert.equal((await hook({ age: 301 })).status, 401);
    assert.equal(submissions, 0);
    assert.equal((await hook()).status, 200);
    assert.equal(submissions, 0);
    assert.equal(
      (
        await hook({
          rawBody: JSON.stringify({ event: "webhook.test", ping: true }),
        })
      ).status,
      200,
    );
    paid = true;
    mismatchAmount = true;
    assert.equal((await hook()).status, 503);
    assert.equal(submissions, 0);
    mismatchAmount = false;
    mismatchExternalId = true;
    assert.equal((await hook()).status, 503);
    assert.equal(submissions, 0);
    mismatchExternalId = false;
    await Promise.all([hook(), hook()]);
    assert.equal(submissions, 1);
    await hook();
    assert.equal(submissions, 1);
    assert.equal(
      (
        await req("/api/orders/" + id, "GET", null, {
          Authorization: "Bearer " + owner,
        })
      ).data.status,
      "submitted",
    );
    // Webhook containing only external_id in data resolves order and triggers fulfillment.
    const idExt = crypto.randomUUID();
    await req(
      "/api/checkout",
      "POST",
      { ...order, id: idExt },
      { Authorization: "Bearer " + owner },
    );
    assert.equal(
      (
        await hook({
          rawBody: JSON.stringify({
            event: "charge.paid",
            data: { external_id: idExt },
          }),
        })
      ).status,
      200,
    );
    assert.equal(submissions, 2);
    assert.equal(
      (
        await req("/api/admin/settings", "PUT", {
          revantApiKey: "rpay_live_another_secret",
        })
      ).response.status,
      409,
    );
    // Legacy uvvipay orders return stored status without calling Revant API.
    const legacyId = crypto.randomUUID();
    db.prepare(
      "INSERT INTO orders(id,owner,service_id,service_name,quantity,amount,status,customer,payment_id,payment_provider,created_at) VALUES(?,?,?,?,100,1000,'waiting_payment','placeholder','legacy-pay','uvvipay',datetime('now'))",
    ).run(
      legacyId,
      (await req("/api/orders/" + id, "GET", null, { Authorization: "Bearer " + owner }))
        ? db.prepare("SELECT owner FROM orders WHERE id=?").get(id).owner
        : "",
      "1",
      "Seguidores",
    );
    const getsBefore = revantGetCalls;
    const legacyRes = await req("/api/orders/" + legacyId, "GET", null, {
      Authorization: "Bearer " + owner,
    });
    assert.equal(legacyRes.response.status, 200);
    assert.equal(legacyRes.data.status, "waiting_payment");
    assert.equal(revantGetCalls, getsBefore);
    // Ambiguous provider failure must never create an automatic duplicate.
    const id2 = crypto.randomUUID();
    providerFails = true;
    await req(
      "/api/checkout",
      "POST",
      { ...order, id: id2 },
      { Authorization: "Bearer " + owner },
    );
    await req("/api/orders/" + id2, "GET", null, {
      Authorization: "Bearer " + owner,
    });
    assert.equal(submissions, 3);
    await req("/api/orders/" + id2, "GET", null, {
      Authorization: "Bearer " + owner,
    });
    assert.equal(submissions, 3);
    assert.equal(
      db.prepare("SELECT status FROM orders WHERE id=?").get(id2).status,
      "fulfillment_unknown",
    );
  } finally {
    globalThis.fetch = original;
    db.close();
  }
});

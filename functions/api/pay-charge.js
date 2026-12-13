/**
 * Cloudflare Pages Function: /api/pay-charge
 * Cria cobrança na pay.co.mz (e-Mola / M-Pesa).
 *
 * Body JSON esperado:
 * {
 *   amount: number,          // MZN (emola min 5, mpesa min 10)
 *   method: "emola"|"mpesa",
 *   phone: "86xxxxxxx" ou "25886xxxxxxx",
 *   email: "user@gmail.com",
 *   name: "Nome",
 *   product: "homejub|roleta|aumento|...",  // tipo interno
 *   productData: { ... }                   // dados para entregar no webhook
 * }
 *
 * Variáveis de ambiente (Cloudflare Secrets):
 * PAY_API_KEY, PAY_MERCHANT_ID, PAY_WALLET_ID, FIREBASE_SERVICE_ACCOUNT
 */

const PAY_BASE = "https://pay.co.mz/api/public/v1";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    },
  });
}

function normalizePhone(phone, method) {
  let p = String(phone || "").replace(/\D/g, "");
  if (p.startsWith("258")) p = p.slice(3);
  if (p.length === 9) p = "258" + p;
  if (method === "emola") {
    if (!/^258(86|87|88)\d{7}$/.test(p)) return null;
  } else if (method === "mpesa") {
    if (!/^258(84|85)\d{7}$/.test(p)) return null;
  }
  return p;
}

async function getFirebase(env) {
  const raw = env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT em falta");
  const sa = typeof raw === "string" ? JSON.parse(raw) : raw;
  const { initializeApp, getApps, cert } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  if (!getApps().length) {
    initializeApp({ credential: cert(sa) });
  }
  return getFirestore();
}

export async function onRequestOptions() {
  return json({ ok: true });
}

export async function onRequestPost(context) {
  const { request, env } = context;

  try {
    const apiKey = env.PAY_API_KEY;
    const merchantId = env.PAY_MERCHANT_ID;
    const walletId = env.PAY_WALLET_ID;

    if (!apiKey || !merchantId || !walletId) {
      return json({ error: "config_missing", message: "Credenciais Pay em falta" }, 500);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "invalid_json" }, 400);
    }

    const amount = Number(body.amount);
    let method = String(body.method || "emola").toLowerCase();
    if (method === "e-mola" || method === "emola") method = "emola";
    if (method === "m-pesa" || method === "mpesa") method = "mpesa";

    if (!["emola", "mpesa"].includes(method)) {
      return json({ error: "invalid_method", message: "Use emola ou mpesa" }, 400);
    }

    const minAmount = method === "emola" ? 5 : 10;
    if (!Number.isFinite(amount) || amount < minAmount) {
      return json({
        error: "invalid_amount",
        message: `Mínimo ${minAmount} MZN para ${method}`,
      }, 400);
    }

    const phone = normalizePhone(body.phone, method);
    if (!phone) {
      return json({
        error: "invalid_msisdn",
        message: method === "emola"
          ? "Número e-Mola inválido (86/87/88)"
          : "Número M-Pesa inválido (84/85)",
      }, 400);
    }

    const email = String(body.email || "").trim().toLowerCase();
    const name = String(body.name || email || "Cliente").slice(0, 80);
    if (!email || !email.includes("@")) {
      return json({ error: "invalid_email" }, 400);
    }

    const product = String(body.product || "generic").slice(0, 40);
    const productData = body.productData && typeof body.productData === "object"
      ? body.productData
      : {};

    const idempotencyKey = String(
      body.idempotencyKey ||
      `dm-${email}-${product}-${amount}-${Date.now()}`
    ).slice(0, 120);

    const payRes = await fetch(`${PAY_BASE}/charges`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "X-Merchant-Id": String(merchantId),
        "X-Wallet-Id": String(walletId),
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        method,
        amount: Math.round(amount * 100) / 100,
        customer_name: name,
        customer_contact: phone,
        customer_email: email,
        wallet_id: Number(walletId),
      }),
    });

    const payText = await payRes.text();
    let payJson;
    try {
      payJson = JSON.parse(payText);
    } catch {
      return json({
        error: "pay_invalid_response",
        status: payRes.status,
        raw: payText.slice(0, 300),
      }, 502);
    }

    if (!payRes.ok) {
      return json({
        error: payJson.error || "pay_error",
        status: payRes.status,
        detail: payJson,
      }, payRes.status >= 400 && payRes.status < 600 ? payRes.status : 502);
    }

    const data = payJson.data || payJson;
    const reference = data.reference || data.transaction_reference;
    if (!reference) {
      return json({ error: "no_reference", detail: payJson }, 502);
    }

    // Guarda pedido pendente para o webhook entregar o produto
    try {
      const db = await getFirebase(env);
      await db.collection("payPedidos").doc(reference).set({
        reference,
        email,
        name,
        phone,
        amount: data.amount ?? amount,
        fee: data.fee ?? null,
        net: data.net ?? null,
        method,
        product,
        productData,
        state: data.state || "pending",
        createdAt: new Date().toISOString(),
        delivered: false,
      }, { merge: true });
    } catch (fbErr) {
      // Cobrança já criada na Pay — regista o erro mas devolve a referência
      console.error("pay-charge firebase:", fbErr.message);
    }

    return json({
      ok: true,
      reference,
      state: data.state || "pending",
      amount: data.amount ?? amount,
      fee: data.fee,
      net: data.net,
      method,
      message: "Pedido enviado. Confirme no telemóvel. O item entra após confirmação.",
    }, payRes.status === 201 ? 201 : 202);
  } catch (e) {
    return json({ error: "server_error", message: String(e.message || e) }, 500);
  }
}

/**
 * Cloudflare Pages Function: /api/pay-webhook
 * Recebe webhooks assinados da pay.co.mz e entrega produtos no Firebase.
 *
 * Eventos: payment.succeeded | payment.failed | payout.paid
 *
 * Variáveis:
 * PAY_WEBHOOK_SECRET, FIREBASE_SERVICE_ACCOUNT
 *
 * URL a registar no painel Pay:
 * https://desafiomoz.pages.dev/api/pay-webhook
 */

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function getFirebase(env) {
  const raw = env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT em falta");
  const sa = typeof raw === "string" ? JSON.parse(raw) : raw;
  const { initializeApp, getApps, cert } = await import("firebase-admin/app");
  const { getFirestore, FieldValue } = await import("firebase-admin/firestore");
  if (!getApps().length) {
    initializeApp({ credential: cert(sa) });
  }
  return { db: getFirestore(), FieldValue };
}

function verifySignature(rawBody, signatureHeader, secret) {
  if (!signatureHeader || !secret) return false;
  const parts = Object.fromEntries(
    signatureHeader.split(",").map((p) => {
      const i = p.indexOf("=");
      return i === -1 ? [p, ""] : [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    })
  );
  const timestamp = parts.t;
  const given = parts.v1;
  if (!timestamp || !given) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;

  // Web Crypto HMAC-SHA256
  return crypto.subtle
    .importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    )
    .then(async (key) => {
      const sig = await crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode(`${timestamp}.${rawBody}`)
      );
      const expected = [...new Uint8Array(sig)]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      if (expected.length !== given.length) return false;
      let ok = true;
      for (let i = 0; i < expected.length; i++) {
        if (expected[i] !== given[i]) ok = false;
      }
      return ok;
    })
    .catch(() => false);
}

/** Entrega conforme product guardado em payPedidos */
async function entregarProduto(db, FieldValue, pedido) {
  const email = String(pedido.email || "").toLowerCase();
  if (!email) return { ok: false, reason: "sem_email" };

  const product = String(pedido.product || "generic");
  const data = pedido.productData || {};
  const amount = Number(pedido.amount) || 0;

  // Registo genérico de pagamento confirmado
  await db.collection("pagamentosPay").add({
    email,
    reference: pedido.reference,
    amount,
    method: pedido.method || null,
    product,
    productData: data,
    at: new Date().toISOString(),
  });

  // ——— Ajustar aqui conforme os teus produtos ———
  if (product === "roleta_giros") {
    const giros = Number(data.giros) || Math.max(1, Math.floor(amount));
    const ref = db.collection("roleta").doc(email);
    await ref.set(
      { giros: FieldValue.increment(giros), updatedAt: new Date().toISOString() },
      { merge: true }
    );
    return { ok: true, delivered: "giros", giros };
  }

  if (product === "homejub") {
    // Ex.: data = { tipo: "moedas"|"jogadas"|"desbloqueio", valor: N }
    const tipo = data.tipo || "moedas";
    const valor = Number(data.valor) || 0;
    const ref = db.collection("jogoEstado").doc(email);
    const patch = { updatedAt: new Date().toISOString() };
    if (tipo === "moedas") patch.moedasTotais = FieldValue.increment(valor || 30);
    if (tipo === "jogadas") patch.jogadasExtraArmazenadas = FieldValue.increment(valor || 20);
    if (tipo === "vidas") patch.vidas = FieldValue.increment(valor || 5);
    if (tipo === "desbloqueio") {
      patch.nivelDesbloqueado = FieldValue.increment(Number(data.niveis) || 10);
    }
    await ref.set(patch, { merge: true });
    return { ok: true, delivered: "homejub", tipo };
  }

  if (product === "pontos" || product === "aumento_checkin") {
    const pts = Number(data.pontos) || Math.floor(amount * 8);
    const uref = db.collection("usuarios").doc(email);
    await uref.set(
      { pontos: FieldValue.increment(pts), updatedAt: new Date().toISOString() },
      { merge: true }
    );
    if (product === "aumento_checkin") {
      await uref.set(
        { checkinBonus: data.checkinBonus || 16, checkinBonusAte: data.ate || "vitalicio" },
        { merge: true }
      );
    }
    return { ok: true, delivered: "pontos", pts };
  }

  // Genérico: só regista — admin pode processar manualmente
  return { ok: true, delivered: "registado", product };
}

export async function onRequestPost(context) {
  const { request, env } = context;

  const rawBody = await request.text();
  const signature = request.headers.get("X-Pay-Signature") || "";
  const eventId = request.headers.get("X-Pay-Event-Id") || "";
  const eventName = request.headers.get("X-Pay-Event") || "";

  const secret = env.PAY_WEBHOOK_SECRET;
  if (secret) {
    const valid = await verifySignature(rawBody, signature, secret);
    if (!valid) {
      return json({ error: "invalid_signature" }, 401);
    }
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  const event = payload.event || eventName || "";
  const data = payload.data || {};
  const reference = data.reference;

  try {
    const { db, FieldValue } = await getFirebase(env);

    // Dedup por event id
    if (eventId) {
      const evRef = db.collection("payWebhookEvents").doc(eventId);
      const evSnap = await evRef.get();
      if (evSnap.exists) {
        return json({ ok: true, duplicate: true });
      }
      await evRef.set({
        event,
        reference: reference || null,
        at: new Date().toISOString(),
      });
    }

    if (event === "payment.succeeded" && reference) {
      const pedRef = db.collection("payPedidos").doc(reference);
      const pedSnap = await pedRef.get();
      if (!pedSnap.exists) {
        // Pedido não criado por nós — só regista
        await db.collection("payPedidosOrfaos").doc(reference).set({
          reference,
          data,
          at: new Date().toISOString(),
        });
        return json({ ok: true, orphan: true });
      }

      const pedido = pedSnap.data();
      if (pedido.delivered) {
        return json({ ok: true, already_delivered: true });
      }

      const result = await entregarProduto(db, FieldValue, { ...pedido, reference });
      await pedRef.set(
        {
          delivered: true,
          deliveredAt: new Date().toISOString(),
          state: "successful",
          deliverResult: result,
        },
        { merge: true }
      );
      return json({ ok: true, ...result });
    }

    if (event === "payment.failed" && reference) {
      await db.collection("payPedidos").doc(reference).set(
        { state: "failed", failedAt: new Date().toISOString() },
        { merge: true }
      );
      return json({ ok: true, failed: true });
    }

    return json({ ok: true, ignored: event || "unknown" });
  } catch (e) {
    console.error("pay-webhook error:", e.message);
    return json({ error: "server_error", message: String(e.message || e) }, 500);
  }
}

export async function onRequestGet() {
  return json({ ok: true, service: "pay-webhook" });
}

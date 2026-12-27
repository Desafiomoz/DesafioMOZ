/**
 * Desafio MOZ – pay.co.mz criar cobrança
 * POST https://desafiomoz.pages.dev/api/pay-charge
 *
 * Body:
 * {
 *   amount, method: "emola"|"mpesa", phone, email, name,
 *   product, productData
 * }
 *
 * Secrets: PAY_API_KEY, PAY_MERCHANT_ID, PAY_WALLET_ID_EMOLA, PAY_WALLET_ID_MPESA, FIREBASE_SERVICE_ACCOUNT
 */

const PAY_BASE = 'https://pay.co.mz/api/public/v1';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS, GET',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json; charset=utf-8',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS });
}

function normalizePhone(phone, method) {
  let p = String(phone || '').replace(/\D/g, '');
  if (p.startsWith('258')) p = p.slice(3);
  if (p.length === 9) p = '258' + p;
  if (method === 'emola') {
    if (!/^258(86|87|88)\d{7}$/.test(p)) return null;
  } else if (method === 'mpesa') {
    if (!/^258(84|85)\d{7}$/.test(p)) return null;
  }
  return p;
}

function b64url(input) {
  let bytes;
  if (typeof input === 'string') bytes = new TextEncoder().encode(input);
  else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
  else bytes = new Uint8Array(input);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function parseServiceAccount(raw) {
  let sa = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!sa || !sa.private_key || !sa.client_email || !sa.project_id) {
    throw new Error('Service account incompleta');
  }
  let pk = String(sa.private_key).replace(/\\n/g, '\n');
  if (!pk.includes('BEGIN PRIVATE KEY')) throw new Error('private_key inválida');
  sa.private_key = pk;
  return sa;
}

async function getAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(
    JSON.stringify({
      iss: sa.client_email,
      sub: sa.client_email,
      scope:
        'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/cloud-platform',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })
  );
  const unsigned = header + '.' + claim;
  const pemBody = sa.private_key
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  const binary = Uint8Array.from(atob(pemBody), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    'pkcs8',
    binary.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(unsigned)
  );
  const jwt = unsigned + '.' + b64url(signature);
  const body =
    'grant_type=' +
    encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') +
    '&assertion=' +
    encodeURIComponent(jwt);
  const tokRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const tok = await tokRes.json();
  if (!tok.access_token) throw new Error('Falha token Google');
  return tok.access_token;
}

function fsBase(projectId) {
  return `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;
}

function strField(s) {
  return { stringValue: String(s ?? '') };
}
function numField(n) {
  return { doubleValue: Number(n) || 0 };
}
function boolField(b) {
  return { booleanValue: !!b };
}
function mapField(obj) {
  const fields = {};
  if (obj && typeof obj === 'object') {
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (typeof v === 'number') fields[k] = numField(v);
      else if (typeof v === 'boolean') fields[k] = boolField(v);
      else fields[k] = strField(v);
    }
  }
  return { mapValue: { fields } };
}

async function fsCreate(token, projectId, collection, docId, fields) {
  const url =
    `${fsBase(projectId)}/${collection}?documentId=` + encodeURIComponent(docId);
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields }),
  });
  if (r.status === 409) {
    const patchUrl =
      `${fsBase(projectId)}/${collection}/` +
      encodeURIComponent(docId) +
      '?' +
      Object.keys(fields)
        .map((f) => 'updateMask.fieldPaths=' + encodeURIComponent(f))
        .join('&');
    const p = await fetch(patchUrl, {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fields }),
    });
    if (!p.ok) throw new Error('FS PATCH ' + p.status);
    return p.json();
  }
  if (!r.ok) throw new Error('FS CREATE ' + r.status + ' ' + (await r.text()));
  return r.json();
}

export async function onRequest(context) {
  const { request, env } = context;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS });
  }
  if (request.method === 'GET') {
    const url = new URL(request.url);
    const reference = url.searchParams.get('reference');
    if (!reference) {
      return json({ ok: true, service: 'pay-charge', msg: 'Use POST para criar cobrança' });
    }
    try {
      const raw = env.FIREBASE_SERVICE_ACCOUNT;
      if (!raw) return json({ ok: false, erro: 'FIREBASE_SERVICE_ACCOUNT em falta' }, 500);
      const sa = parseServiceAccount(raw);
      const token = await getAccessToken(sa);
      const docId = String(reference).replace(/\//g, '_');
      const r = await fetch(
        fsBase(sa.project_id) + '/payPedidos/' + encodeURIComponent(docId),
        { headers: { Authorization: 'Bearer ' + token } }
      );
      if (r.status === 404) return json({ ok: true, reference, state: 'unknown', delivered: false });
      if (!r.ok) return json({ ok: false, erro: 'FS ' + r.status }, 500);
      const doc = await r.json();
      const f = doc.fields || {};
      const state = f.state && f.state.stringValue ? f.state.stringValue : 'pending';
      const delivered = !!(f.delivered && f.delivered.booleanValue);
      return json({ ok: true, reference, state, delivered });
    } catch (e) {
      return json({ ok: false, erro: String(e.message || e) }, 500);
    }
  }
  if (request.method !== 'POST') {
    return json({ ok: false, erro: 'Só POST' }, 405);
  }

  const apiKey = env.PAY_API_KEY;
  const merchantId = env.PAY_MERCHANT_ID;
  // Duas carteiras: e-Mola e M-Pesa (fallback para PAY_WALLET_ID antigo)
  const walletEmola = env.PAY_WALLET_ID_EMOLA || env.PAY_WALLET_EMOLA || env.PAY_WALLET_ID || '';
  const walletMpesa = env.PAY_WALLET_ID_MPESA || env.PAY_WALLET_MPESA || env.PAY_WALLET_ID || '';
  if (!apiKey || !merchantId) {
    return json({ ok: false, erro: 'Credenciais Pay em falta (PAY_API_KEY / PAY_MERCHANT_ID)' }, 500);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ ok: false, erro: 'JSON inválido' }, 400);
  }

  const amount = Number(body.amount);
  let method = String(body.method || 'emola').toLowerCase();
  if (method === 'e-mola') method = 'emola';
  if (method === 'm-pesa') method = 'mpesa';
  if (!['emola', 'mpesa'].includes(method)) {
    return json({ ok: false, erro: 'method deve ser emola ou mpesa' }, 400);
  }

  const walletId = method === 'mpesa' ? walletMpesa : walletEmola;
  if (!walletId) {
    return json({
      ok: false,
      erro: method === 'mpesa'
        ? 'Carteira M-Pesa em falta. Na Cloudflare define PAY_WALLET_ID_MPESA'
        : 'Carteira e-Mola em falta. Na Cloudflare define PAY_WALLET_ID_EMOLA (=78394)',
    }, 500);
  }

  const minAmount = method === 'mpesa' ? 10 : 5;
  if (!Number.isFinite(amount) || amount < minAmount) {
    return json({
      ok: false,
      erro: 'Mínimo ' + minAmount + ' MZN para ' + method,
    }, 400);
  }

  const phone = normalizePhone(body.phone, method);
  if (!phone) {
    return json({
      ok: false,
      erro:
        method === 'emola'
          ? 'Número e-Mola inválido (86/87/88)'
          : 'Número M-Pesa inválido (84/85)',
    }, 400);
  }

  const email = String(body.email || '')
    .trim()
    .toLowerCase();
  const name = String(body.name || email || 'Cliente').slice(0, 80);
  if (!email || email.indexOf('@') === -1) {
    return json({ ok: false, erro: 'Email inválido' }, 400);
  }

  const product = String(body.product || 'generic').slice(0, 40);
  const productData =
    body.productData && typeof body.productData === 'object' ? body.productData : {};

  const idempotencyKey = String(
    body.idempotencyKey || 'dm-' + email + '-' + product + '-' + amount + '-' + Date.now()
  ).slice(0, 120);

  try {
    // Formato oficial pay.co.mz (wallet só no header X-Wallet-Id)
    const chargeBody = {
      amount: Math.round(Number(amount) * 100) / 100,
      method: method, // "emola" | "mpesa"
      customer_name: name,
      customer_contact: phone, // 25886xxxxxxx
      customer_email: email,
    };

    const payRes = await fetch(PAY_BASE + '/charges', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + apiKey,
        'X-Merchant-Id': String(merchantId).trim(),
        'X-Wallet-Id': String(walletId).trim(),
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(chargeBody),
    });

    const payText = await payRes.text();
    let payJson;
    try {
      payJson = JSON.parse(payText);
    } catch (e) {
      return json({
        ok: false,
        erro: 'Resposta inválida da Pay',
        status: payRes.status,
        raw: payText.slice(0, 200),
      }, 502);
    }

    if (!payRes.ok) {
      let erroMsg = 'Erro Pay';
      if (typeof payJson.error === 'string') erroMsg = payJson.error;
      else if (payJson.error && payJson.error.message) erroMsg = payJson.error.message;
      else if (payJson.error && payJson.error.code) erroMsg = String(payJson.error.code);
      else if (payJson.message) erroMsg = payJson.message;
      // Mensagens mais claras
      if (/invalid_request/i.test(erroMsg)) {
        erroMsg = method === 'mpesa'
          ? 'Pedido rejeitado (invalid_request). Verifica número 84/85, valor ≥10 MT e PAY_WALLET_ID_MPESA=17080.'
          : 'Pedido rejeitado (invalid_request). Verifica número 86/87/88, valor ≥5 MT e PAY_WALLET_ID_EMOLA=78394.';
      }
      if (/service_unavailable/i.test(erroMsg)) {
        erroMsg = (method === 'mpesa' ? 'M-Pesa' : 'e-Mola')
          + ' indisponível agora na pay.co.mz (service_unavailable). Tenta o outro método ou espera uns minutos. Abaixo do mínimo usa pagamento manual (ID).';
      }
      return json({
        ok: false,
        erro: erroMsg,
        detail: payJson,
        sent: {
          method: method,
          amount: chargeBody.amount,
          customer_contact: phone,
          merchant_id: String(merchantId).trim(),
          wallet_id_header: String(walletId).trim(),
        },
      }, payRes.status >= 400 && payRes.status < 600 ? payRes.status : 502);
    }

    const data = payJson.data || payJson;
    const reference = data.reference || data.transaction_reference;
    if (!reference) {
      return json({ ok: false, erro: 'Sem reference', detail: payJson }, 502);
    }

    try {
      const raw = env.FIREBASE_SERVICE_ACCOUNT;
      if (raw) {
        const sa = parseServiceAccount(raw);
        const token = await getAccessToken(sa);
        const docId = String(reference).replace(/\//g, '_');
        await fsCreate(token, sa.project_id, 'payPedidos', docId, {
          reference: strField(reference),
          email: strField(email),
          name: strField(name),
          phone: strField(phone),
          amount: numField(data.amount != null ? data.amount : amount),
          fee: numField(data.fee != null ? data.fee : 0),
          net: numField(data.net != null ? data.net : 0),
          method: strField(method),
          product: strField(product),
          productData: mapField(productData),
          state: strField(data.state || 'pending'),
          createdAt: strField(new Date().toISOString()),
          delivered: boolField(false),
        });
      }
    } catch (fbErr) {
      console.error('pay-charge firebase:', fbErr && fbErr.message);
    }

    return json({
      ok: true,
      reference: reference,
      state: data.state || 'pending',
      amount: data.amount != null ? data.amount : amount,
      fee: data.fee,
      net: data.net,
      method: method,
      mensagem: 'Pedido enviado. Confirme no telemóvel.',
    });
  } catch (e) {
    return json({
      ok: false,
      erro: 'Erro: ' + (e && e.message ? e.message : String(e)),
    }, 500);
  }
}

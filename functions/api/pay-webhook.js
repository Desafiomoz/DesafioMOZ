/**
 * Desafio MOZ – pay.co.mz webhook
 * POST https://desafiomoz.pages.dev/api/pay-webhook
 *
 * Secrets: PAY_WEBHOOK_SECRET (opcional), FIREBASE_SERVICE_ACCOUNT
 */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS, GET',
  'Access-Control-Allow-Headers': 'Content-Type, X-Pay-Signature, X-Pay-Event, X-Pay-Event-Id',
  'Content-Type': 'application/json; charset=utf-8',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS });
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
function intField(n) {
  return { integerValue: String(Math.floor(Number(n) || 0)) };
}
function boolField(b) {
  return { booleanValue: !!b };
}

function fromFs(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return parseInt(v.integerValue, 10);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('mapValue' in v) {
    const f = (v.mapValue && v.mapValue.fields) || {};
    const o = {};
    for (const k of Object.keys(f)) o[k] = fromFs(f[k]);
    return o;
  }
  return null;
}

function docData(doc) {
  if (!doc || !doc.fields) return {};
  const o = {};
  for (const k of Object.keys(doc.fields)) o[k] = fromFs(doc.fields[k]);
  return o;
}

async function fsGet(token, projectId, path) {
  const r = await fetch(fsBase(projectId) + '/' + path, {
    headers: { Authorization: 'Bearer ' + token },
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('GET ' + path + ' ' + r.status);
  return r.json();
}

async function fsPatch(token, projectId, path, fields, mask) {
  let url = fsBase(projectId) + '/' + path;
  if (mask && mask.length) {
    url += '?' + mask.map((f) => 'updateMask.fieldPaths=' + encodeURIComponent(f)).join('&');
  }
  const r = await fetch(url, {
    method: 'PATCH',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields }),
  });
  if (!r.ok) throw new Error('PATCH ' + path + ' ' + r.status + ' ' + (await r.text()));
  return r.json();
}

async function fsCreate(token, projectId, collection, docId, fields) {
  const url =
    fsBase(projectId) +
    '/' +
    collection +
    (docId ? '?documentId=' + encodeURIComponent(docId) : '');
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields }),
  });
  if (r.status === 409) return { exists: true };
  if (!r.ok) throw new Error('CREATE ' + r.status + ' ' + (await r.text()));
  return r.json();
}

async function verifySignature(rawBody, signatureHeader, secret) {
  if (!signatureHeader || !secret) return false;
  const parts = {};
  signatureHeader.split(',').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) parts[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  });
  const timestamp = parts.t;
  const given = parts.v1;
  if (!timestamp || !given) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(timestamp + '.' + rawBody)
  );
  const expected = [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  if (expected.length !== given.length) return false;
  let ok = true;
  for (let i = 0; i < expected.length; i++) {
    if (expected[i] !== given[i]) ok = false;
  }
  return ok;
}

async function entregar(token, projectId, pedido) {
  const email = String(pedido.email || '').toLowerCase();
  if (!email) return { ok: false, reason: 'sem_email' };

  const product = String(pedido.product || 'generic');
  const data = pedido.productData || {};
  const amount = Number(pedido.amount) || 0;

  const logId = 'pay_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
  try {
    await fsCreate(token, projectId, 'pagamentosPay', logId, {
      email: strField(email),
      reference: strField(pedido.reference || ''),
      amount: numField(amount),
      method: strField(pedido.method || ''),
      product: strField(product),
      at: strField(new Date().toISOString()),
    });
  } catch (e) {}

  if (product === 'roleta_giros') {
    const giros = Number(data.giros) || Math.max(1, Math.floor(amount));
    const path = 'roleta/' + encodeURIComponent(email);
    let doc = await fsGet(token, projectId, path);
    const actual =
      doc && doc.fields && doc.fields.giros ? fromFs(doc.fields.giros) || 0 : 0;
    await fsPatch(
      token,
      projectId,
      path,
      {
        giros: intField(actual + giros),
        updatedAt: strField(new Date().toISOString()),
      },
      ['giros', 'updatedAt']
    );
    return { ok: true, delivered: 'giros', giros: giros };
  }

  if (product === 'homejub') {
    const tipo = data.tipo || 'moedas';
    const valor = Number(data.valor) || 0;
    const path = 'jogoEstado/' + encodeURIComponent(email);
    let doc = await fsGet(token, projectId, path);
    const fields = (doc && doc.fields) || {};
    const getN = (k, d) => {
      const v = fields[k];
      if (!v) return d;
      const n = fromFs(v);
      return n != null ? Number(n) : d;
    };
    const patch = { actualizadoEm: strField(new Date().toISOString()) };
    const mask = ['actualizadoEm'];
    if (tipo === 'moedas') {
      patch.moedasTotais = intField(getN('moedasTotais', 0) + (valor || 30));
      mask.push('moedasTotais');
    }
    if (tipo === 'jogadas') {
      patch.jogadasExtraArmazenadas = intField(
        getN('jogadasExtraArmazenadas', 0) + (valor || 20)
      );
      mask.push('jogadasExtraArmazenadas');
    }
    if (tipo === 'vidas') {
      patch.vidas = intField(getN('vidas', 5) + (valor || 5));
      mask.push('vidas');
    }
    if (tipo === 'desbloqueio') {
      const n = Number(data.niveis) || 10;
      patch.nivelDesbloqueado = intField(getN('nivelDesbloqueado', 1) + n);
      mask.push('nivelDesbloqueado');
    }
    await fsPatch(token, projectId, path, patch, mask);
    return { ok: true, delivered: 'homejub', tipo: tipo };
  }

  if (product === 'pontos' || product === 'aumento_checkin') {
    const pts = Number(data.pontos) || Math.floor(amount * 8);
    const qUrl =
      'https://firestore.googleapis.com/v1/projects/' +
      projectId +
      '/databases/(default)/documents:runQuery';
    const qRes = await fetch(qUrl, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'usuarios' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'email' },
              op: 'EQUAL',
              value: { stringValue: email },
            },
          },
          limit: 1,
        },
      }),
    });
    const rows = await qRes.json();
    let userPath = null;
    let userData = {};
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (row.document) {
          userPath = row.document.name.replace(/^.*\/documents\//, '');
          userData = docData(row.document);
        }
      }
    }
    if (userPath) {
      const novos = (Number(userData.pontos) || 0) + pts;
      const patch = {
        pontos: intField(novos),
        ultimaAtualizacao: strField(new Date().toISOString()),
      };
      const mask = ['pontos', 'ultimaAtualizacao'];
      if (product === 'aumento_checkin') {
        patch.checkinBonus = intField(data.checkinBonus || 16);
        patch.checkinBonusAte = strField(data.ate || 'vitalicio');
        mask.push('checkinBonus', 'checkinBonusAte');
      }
      await fsPatch(token, projectId, userPath, patch, mask);
      return { ok: true, delivered: 'pontos', pts: pts, total: novos };
    }
    return { ok: false, reason: 'user_not_found' };
  }

  return { ok: true, delivered: 'registado', product: product };
}

export async function onRequest(context) {
  const { request, env } = context;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS });
  }

  if (request.method === 'GET') {
    return json({ ok: true, service: 'pay-webhook', msg: 'Webhook Pay.co.mz no ar' });
  }

  if (request.method !== 'POST') {
    return json({ ok: false, erro: 'Só POST' }, 405);
  }

  const rawBody = await request.text();
  const signature = request.headers.get('X-Pay-Signature') || '';
  const eventId = request.headers.get('X-Pay-Event-Id') || '';
  const eventName = request.headers.get('X-Pay-Event') || '';

  const secret = env.PAY_WEBHOOK_SECRET;
  if (secret) {
    const valid = await verifySignature(rawBody, signature, secret);
    if (!valid) {
      return json({ ok: false, erro: 'invalid_signature' }, 401);
    }
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch (e) {
    return json({ ok: false, erro: 'invalid_json' }, 400);
  }

  const event = payload.event || eventName || '';
  const data = payload.data || {};
  const reference = data.reference;

  try {
    const raw = env.FIREBASE_SERVICE_ACCOUNT;
    if (!raw) {
      return json({ ok: false, erro: 'FIREBASE_SERVICE_ACCOUNT em falta' }, 500);
    }
    const sa = parseServiceAccount(raw);
    const token = await getAccessToken(sa);
    const projectId = sa.project_id;

    if (eventId) {
      const ev = await fsCreate(token, projectId, 'payWebhookEvents', eventId, {
        event: strField(event),
        reference: strField(reference || ''),
        at: strField(new Date().toISOString()),
      });
      if (ev && ev.exists) {
        return json({ ok: true, duplicate: true });
      }
    }

    if (event === 'payment.succeeded' && reference) {
      const docId = String(reference).replace(/\//g, '_');
      const pedPath = 'payPedidos/' + encodeURIComponent(docId);
      const pedDoc = await fsGet(token, projectId, pedPath);

      if (!pedDoc) {
        await fsCreate(token, projectId, 'payPedidosOrfaos', docId, {
          reference: strField(reference),
          amount: numField(data.amount),
          method: strField(data.method || ''),
          at: strField(new Date().toISOString()),
        });
        return json({ ok: true, orphan: true });
      }

      const pedido = docData(pedDoc);
      if (pedido.delivered === true) {
        return json({ ok: true, already_delivered: true });
      }

      const result = await entregar(token, projectId, {
        ...pedido,
        reference: reference,
      });

      await fsPatch(
        token,
        projectId,
        pedPath,
        {
          delivered: boolField(true),
          deliveredAt: strField(new Date().toISOString()),
          state: strField('successful'),
        },
        ['delivered', 'deliveredAt', 'state']
      );

      return json({ ok: true, ...result });
    }

    if (event === 'payment.failed' && reference) {
      const docId = String(reference).replace(/\//g, '_');
      try {
        await fsPatch(
          token,
          projectId,
          'payPedidos/' + encodeURIComponent(docId),
          {
            state: strField('failed'),
            failedAt: strField(new Date().toISOString()),
          },
          ['state', 'failedAt']
        );
      } catch (e) {}
      return json({ ok: true, failed: true });
    }

    return json({ ok: true, ignored: event || 'unknown' });
  } catch (e) {
    return json({
      ok: false,
      erro: 'Erro: ' + (e && e.message ? e.message : String(e)),
    }, 500);
  }
}

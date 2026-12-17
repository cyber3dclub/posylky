/* Посилки · статична версія (GitHub Pages)
 * Уся «серверна» логіка працює в браузері. Дані й ключі зберігаються на цьому пристрої (localStorage).
 * Якщо Нова Пошта чи Checkbox блокують запити з браузера (CORS), вкажи в налаштуваннях адресу проксі (worker.js).
 */
'use strict';

const NP_URL = 'https://api.novaposhta.ua/v2.0/json/';
const CB_URLS = ['https://api.checkbox.ua/api/v1', 'https://dev-api.checkbox.ua/api/v1'];
const ST_FISCAL = [9, 10, 11, 106], ST_CANCEL = [2, 102, 103, 105, 108], ST_FINAL = [2, 9, 10, 11, 102, 103, 105, 106, 108];

const SETTINGS_FIELDS = {
  'np.api_key': 'secret', 'np.sender_phone': 'phone',
  'checkbox.base_url': 'url', 'checkbox.license_key': 'secret', 'checkbox.pin_code': 'secret',
  'checkbox.send_receipt_sms': 'bool', 'checkbox.ettn_payment_label': 'str', 'proxy': 'str',
};

/* ---------- сховище ---------- */
const LS = {
  get(k, d) { try { const v = localStorage.getItem('pz_' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { v === null ? localStorage.removeItem('pz_' + k) : localStorage.setItem('pz_' + k, JSON.stringify(v)); } catch (e) { throw new Error('Не вдалося зберегти на пристрої: ' + e.message); } },
};
function dbLoad() { return LS.get('db', {seq: 0, lseq: 0, parcels: [], log: []}); }
function dbSave(d) { if (d.log.length > 3000) d.log = d.log.slice(-3000); LS.set('db', d); }
function cfg(k) { const s = LS.get('settings', {}); return s[k] ?? (k === 'checkbox.base_url' ? CB_URLS[0] : null); }
const now = () => new Date().toISOString();
function plog(d, pid, kind, message) { d.log.push({id: ++d.lseq, parcel_id: pid, ts: now(), kind, message}); }
function find(d, id) { const p = d.parcels.find(x => x.id === +id); if (!p) throw new Error('Посилку не знайдено'); return p; }

function normalizeTtn(raw) {
  const d = String(raw).replace(/\D+/g, '');
  if (d.length < 11) return null;
  if (d.length > 14) { const m = d.match(/^(20|59|1\d)\d{12}/); if (m) return m[0]; return d.slice(0, 14); }
  return d;
}
function normalizePhone(p) {
  if (!p) return null;
  let d = String(p).replace(/\D+/g, '');
  if (d.length === 10 && d[0] === '0') d = '38' + d;
  if (d.length === 9) d = '380' + d;
  return d.length === 12 ? d : null;
}
function uuid() { return crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }); }

/* ---------- мережа ---------- */
async function http(url, opt) {
  const proxy = (cfg('proxy') || '').trim().replace(/\/+$/, '');
  const target = proxy ? proxy + '/?u=' + encodeURIComponent(url) : url;
  try {
    return await fetch(target, opt);
  } catch (e) {
    const host = new URL(url).host;
    throw new Error(proxy ? `Проксі недоступний (${e.message})` : `Браузер заблокував запит до ${host} (CORS). Вкажи проксі в налаштуваннях.`);
  }
}

/* Нова Пошта */
async function npCall(model, method, props = {}) {
  const key = cfg('np.api_key');
  if (!key) throw new Error('Вкажи ключ API Нової Пошти в налаштуваннях');
  const r = await http(NP_URL, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({apiKey: key, modelName: model, calledMethod: method, methodProperties: props})});
  const j = await r.json().catch(() => null);
  if (!j) throw new Error('НП: некоректна відповідь');
  if (!j.success) throw new Error('НП: ' + ([...(j.errors || []), ...(j.warnings || [])].join('; ') || 'помилка'));
  return j.data || [];
}
function npNormalize(d) {
  const num = k => (d[k] !== undefined && d[k] !== '' ? +d[k] || 0 : 0);
  return {
    ttn: String(d.Number), status_code: +d.StatusCode || 0, status_text: d.Status || '',
    recipient_name: (d.RecipientFullNameEW || '').trim() || (d.RecipientFullName || '').trim() || null,
    recipient_phone: normalizePhone(d.PhoneRecipient), city: d.CityRecipient || null,
    warehouse: d.WarehouseRecipient || d.RecipientAddress || null, description: d.CargoDescriptionString || null,
    weight: num('DocumentWeight') || null, cod_amount: num('AfterpaymentOnGoodsCost') || num('RedeliverySum'),
    announced_price: num('AnnouncedPrice'), delivery_cost: num('DocumentCost'),
  };
}
async function npTrack(ttns) {
  const out = {}, phone = normalizePhone(cfg('np.sender_phone')) || '';
  const list = [...new Set(ttns)];
  for (let i = 0; i < list.length; i += 100) {
    const docs = list.slice(i, i + 100).map(t => ({DocumentNumber: t, Phone: phone}));
    for (const d of await npCall('TrackingDocument', 'getStatusDocuments', {Documents: docs})) out[String(d.Number)] = npNormalize(d);
  }
  return out;
}

/* Checkbox */
class CbError extends Error { constructor(m, s) { super(m); this.status = s; } }
function cbTokenKey() { return 'tok_' + [cfg('checkbox.base_url'), cfg('checkbox.license_key'), cfg('checkbox.pin_code')].join('|').split('').reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7); }
async function cb(method, path, body = null, auth = true, retry = true) {
  const lic = cfg('checkbox.license_key');
  if (!lic || !cfg('checkbox.pin_code')) throw new Error('Вкажи ключ ліцензії каси і пін касира в налаштуваннях');
  const h = {'Content-Type': 'application/json', 'X-Client-Name': 'Posylky-Static', 'X-Client-Version': '1.0', 'X-License-Key': lic};
  if (auth) h.Authorization = 'Bearer ' + await cbToken();
  const r = await http(cfg('checkbox.base_url') + path, {method, headers: h, body: body === null ? undefined : JSON.stringify(body)});
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && auth && retry) { LS.set(cbTokenKey(), null); return cb(method, path, body, auth, false); }
  if (r.status >= 400) {
    const parts = ['message', 'detail', 'error'].filter(k => j[k]).map(k => typeof j[k] === 'string' ? j[k] : JSON.stringify(j[k]));
    throw new CbError(`Checkbox ${r.status}: ${parts.join(' · ') || r.statusText}`, r.status);
  }
  return j || {};
}
async function cbToken() {
  let t = LS.get(cbTokenKey(), null);
  if (t) return t;
  const r = await cb('POST', '/cashier/signinPinCode', {pin_code: String(cfg('checkbox.pin_code'))}, false);
  if (!r.access_token) throw new Error('Checkbox: не вдалося авторизуватися');
  LS.set(cbTokenKey(), r.access_token);
  return r.access_token;
}
function cbGoods(items) {
  let total = 0;
  const goods = items.map((it, i) => {
    const price = Math.round(+it.price * 100), qty = Math.round(+(it.qty || 1) * 1000);
    total += Math.round(price * qty / 1000);
    return {good: {code: 'P' + (i + 1), name: String(it.name).slice(0, 250), price}, quantity: qty, is_return: false};
  });
  return [goods, total];
}

/* ---------- логіка посилок ---------- */
function upsert(d, n) {
  let p = d.parcels.find(x => x.ttn === n.ttn);
  if (!p) {
    p = {id: ++d.seq, ttn: n.ttn, receipt_state: 'none', created_at: now(), note: null};
    d.parcels.push(p);
    plog(d, p.id, 'status', n.status_code + ' · ' + n.status_text);
  } else if (p.status_code !== n.status_code) plog(d, p.id, 'status', n.status_code + ' · ' + n.status_text);
  for (const [k, v] of Object.entries(n)) if (v !== null || !['recipient_name', 'recipient_phone', 'city', 'warehouse', 'description'].includes(k)) p[k] = v;
  p.status_checked_at = p.updated_at = now();
  return p;
}
async function ettnApply(d, p, r) {
  const st = r.status || '', prev = p.ettn_status;
  p.ettn_status = st;
  if (st === 'DONE' || st === 'DONE_WITHOUT_SMS') {
    if (p.receipt_state === 'done') return;
    let fn = null;
    if (r.receiptId) { try { fn = (await cb('GET', '/receipts/' + r.receiptId)).fiscal_code || null; } catch {} }
    Object.assign(p, {receipt_state: 'done', receipt_id: r.receiptId || null, fiscal_code: fn, fiscalized_at: now(), receipt_error: null});
    plog(d, p.id, 'receipt', 'Checkbox провів чек' + (fn ? ', ФН ' + fn : '') + (st === 'DONE_WITHOUT_SMS' ? ' (без SMS)' : ''));
  } else if (st === 'CANCELLED' || st === 'RETURNED') {
    if (p.receipt_state === 'cancelled') return;
    p.receipt_state = 'cancelled';
    plog(d, p.id, 'receipt', st === 'RETURNED' ? 'Checkbox: посилку повернуто, чек не проводиться' : 'Checkbox: проєкт чека скасовано');
  } else if (st === 'RECEIPT_ERROR') {
    p.receipt_state = 'error'; p.receipt_error = r.rawError || 'Помилка фіскалізації в Checkbox';
    if (prev !== st) plog(d, p.id, 'error', p.receipt_error);
  } else if (st === 'CREATED' && p.receipt_state === 'error') { p.receipt_state = 'draft'; p.receipt_error = null; }
}
async function ettnSync(d, p) {
  if (!p.ettn_order_id || !['draft', 'error'].includes(p.receipt_state)) return;
  try { await ettnApply(d, p, await cb('GET', '/ettn/' + p.ettn_order_id)); } catch (e) { plog(d, p.id, 'error', e.message); }
}
async function ettnDelete(p) {
  if (!p.ettn_order_id) return;
  try { await cb('DELETE', '/ettn/' + p.ettn_order_id); } catch (e) { if (e.status !== 404) throw e; }
  p.ettn_order_id = null;
}

function out(p) {
  const o = {...p};
  o.receipt_url = o.receipt_state === 'done' && o.receipt_id ? 'https://check.checkbox.ua/' + o.receipt_id : null;
  return o;
}

/* ---------- налаштування ---------- */
function mask(v) { v = String(v || ''); return !v ? '' : v.length <= 4 ? '••••' : '••••' + v.slice(-4); }
function settingsPublic() {
  const o = {};
  for (const [k, t] of Object.entries(SETTINGS_FIELDS)) o[k] = t === 'secret' ? {set: !!cfg(k), mask: mask(cfg(k))} : cfg(k);
  return o;
}
function settingsSave(v) {
  const s = LS.get('settings', {});
  for (const [k, t] of Object.entries(SETTINGS_FIELDS)) {
    if (!(k in v)) continue;
    let x = v[k];
    if (t === 'secret') { x = String(x || '').trim(); if (x) s[k] = x; continue; }
    if (t === 'bool') s[k] = !!x;
    else if (t === 'phone') { const ph = normalizePhone(x); if (x && !ph) throw new Error('Телефон відправника: формат 380XXXXXXXXX'); s[k] = ph; }
    else if (t === 'url') { if (!CB_URLS.includes(x)) throw new Error('Невідомий сервер Checkbox'); s[k] = x; }
    else { x = String(x || '').trim(); s[k] = x || null; }
  }
  if (s.proxy && !/^https:\/\//.test(s.proxy)) throw new Error('Проксі має починатися з https://');
  LS.set('settings', s);
  return settingsPublic();
}

/* ---------- API, сумісний з інтерфейсом ---------- */
const BACKEND = {
  async list(q) {
    const d = dbLoad(), f = q.get('f') || 'all', s = (q.get('s') || '').trim().toLowerCase(), digits = s.replace(/\D/g, '');
    let ps = d.parcels.slice();
    if (['draft', 'done', 'error', 'none', 'cancelled'].includes(f)) ps = ps.filter(p => p.receipt_state === f);
    if (f === 'transit') ps = ps.filter(p => !ST_FINAL.includes(p.status_code));
    if (s) ps = ps.filter(p => (p.ttn || '').includes(s) || (p.recipient_name || '').toLowerCase().includes(s) || (p.city || '').toLowerCase().includes(s) || (digits && (p.recipient_phone || '').includes(digits)));
    ps.sort((a, b) => b.created_at.localeCompare(a.created_at));
    const counts = {};
    d.parcels.forEach(p => counts[p.receipt_state] = (counts[p.receipt_state] || 0) + 1);
    return {parcels: ps.slice(0, 300).map(out), counts};
  },
  async get(q) {
    const d = dbLoad(), p = find(d, q.get('id'));
    return {parcel: out(p), log: d.log.filter(l => l.parcel_id === p.id).slice(-30).reverse()};
  },
  async scan(b) {
    const ttn = normalizeTtn(b.code || '');
    if (!ttn) throw new Error('Не схоже на номер ТТН');
    const n = (await npTrack([ttn]))[ttn];
    if (!n || n.status_code === 3) throw new Error(`ТТН ${ttn} не знайдено в НП`);
    const d = dbLoad(), p = upsert(d, n);
    await ettnSync(d, p);
    dbSave(d);
    return {parcel: out(p)};
  },
  async refresh(b) { const d = dbLoad(); return this.scan({code: find(d, b.id).ttn}); },
  async draft(b) {
    const d = dbLoad(), p = find(d, b.id);
    if (['done', 'fiscalizing'].includes(p.receipt_state)) throw new Error('Чек уже проведено');
    const items = (b.items || []).map(i => ({name: String(i.name || '').trim(), price: Math.round(+String(i.price).replace(',', '.') * 100) / 100, qty: Math.round(+String(i.qty || 1).replace(',', '.') * 1000) / 1000}))
      .filter(i => i.name && i.price > 0 && i.qty > 0);
    if (!items.length) throw new Error('Додай хоча б одну позицію з ціною');
    const total = Math.round(items.reduce((s, i) => s + i.price * i.qty, 0) * 100) / 100;
    Object.assign(p, {receipt_state: 'draft', receipt_items: items, receipt_total: total, receipt_phone: normalizePhone(b.phone), receipt_error: null, updated_at: now()});
    plog(d, p.id, 'receipt', 'Відкладений чек на ' + total.toFixed(2) + ' грн');
    try {
      await ettnDelete(p);
      const [goods, kop] = cbGoods(items);
      const pay = {value: kop, ettn: p.ttn};
      if (cfg('checkbox.ettn_payment_label')) pay.label = cfg('checkbox.ettn_payment_label');
      const body = {receipt_body: {goods, payments: [pay]}, provider: 'novapost'};
      const sp = normalizePhone(cfg('np.sender_phone')); if (sp) body.senderPhone = sp;
      const ph = p.receipt_phone || p.recipient_phone;
      if (ph && cfg('checkbox.send_receipt_sms')) body.receipt_body.delivery = {phone: ph};
      const r = await cb('POST', '/ettn', body);
      p.ettn_order_id = r.id; p.receipt_id = null;
      plog(d, p.id, 'receipt', "Проєкт чека створено в Checkbox, прив'язано до ТТН");
      await ettnApply(d, p, r);
    } catch (e) {
      p.receipt_state = 'error'; p.receipt_error = e.message; plog(d, p.id, 'error', e.message);
    }
    dbSave(d);
    return {parcel: out(p)};
  },
  async cancel(b) {
    const d = dbLoad(), p = find(d, b.id);
    if (!['draft', 'error'].includes(p.receipt_state)) throw new Error('Немає відкладеного чека для скасування');
    await ettnDelete(p);
    p.receipt_state = 'cancelled'; plog(d, p.id, 'receipt', 'Скасовано вручну');
    dbSave(d);
    return {parcel: out(p)};
  },
  async fiscalize(b) {
    const d = dbLoad(), p = find(d, b.id);
    if (!p.ettn_order_id || !['draft', 'error'].includes(p.receipt_state)) throw new Error('Немає проєкту чека в Checkbox');
    try { await ettnApply(d, p, await cb('PUT', '/ettn/fiscalize-manually/' + p.ettn_order_id)); plog(d, p.id, 'info', 'Запит на ручне проведення відправлено'); }
    catch (e) { p.receipt_state = 'error'; p.receipt_error = e.message; plog(d, p.id, 'error', e.message); }
    dbSave(d);
    return {parcel: out(p)};
  },
  async note(b) { const d = dbLoad(), p = find(d, b.id); p.note = String(b.note || '').slice(0, 1000); dbSave(d); return {parcel: out(p)}; },
  async delete(b) {
    const d = dbLoad(), p = find(d, b.id);
    if (['done', 'fiscalizing'].includes(p.receipt_state)) throw new Error('Посилку з проведеним чеком видаляти не можна');
    d.parcels = d.parcels.filter(x => x.id !== p.id); d.log = d.log.filter(l => l.parcel_id !== p.id);
    dbSave(d); return {};
  },
  async sync() {
    const d = dbLoad(), stats = {checked: 0, changed: 0};
    const month = Date.now() - 60 * 864e5;
    const rows = d.parcels.filter(p => (!ST_FINAL.includes(p.status_code) || ['draft', 'error'].includes(p.receipt_state)) && Date.parse(p.created_at) > month);
    if (rows.length && cfg('np.api_key')) {
      const data = await npTrack(rows.map(p => p.ttn));
      for (const p of rows) {
        stats.checked++;
        const n = data[p.ttn]; if (!n) continue;
        if (n.status_code !== p.status_code) stats.changed++;
        upsert(d, n);
      }
    }
    if (cfg('checkbox.license_key')) for (const p of d.parcels) await ettnSync(d, p);
    dbSave(d);
    LS.set('last_sync', now());
    return {stats};
  },
  async settings() { return {settings: settingsPublic(), banner: !!LS.get('banner', null)}; },
  async settings_save(b) { return {settings: settingsSave(b.values || {})}; },
  async test_np() {
    const r = await npCall('Counterparty', 'getCounterparties', {CounterpartyProperty: 'Sender', Page: 1});
    return {message: 'Ключ працює' + (r[0]?.Description ? ': ' + r[0].Description : '')};
  },
  async test_cb() {
    const me = await cb('GET', '/cashier/me'), sh = await cb('GET', '/cashier/shift').catch(() => null);
    return {message: 'Касир: ' + (me.full_name || me.login || '—') + ' · зміна ' + (sh?.status === 'OPENED' ? 'відкрита' : 'закрита') + (cfg('checkbox.base_url') === CB_URLS[1] ? ' (ТЕСТОВИЙ сервер)' : '')};
  },
  async banner_save(b) {
    if (!b.image) { LS.set('banner', null); return {}; }
    if (!/^data:image\/(png|jpeg|webp|svg\+xml);base64,/.test(b.image)) throw new Error('Формат: PNG, JPG, WebP або SVG');
    if (b.image.length > 1400000) throw new Error('Файл завеликий — до 1 МБ');
    LS.set('banner', b.image); return {};
  },
  async theme(b) { LS.set('theme', b.theme); return {}; },
  backup(withKeys) {
    const d = dbLoad();
    const data = {app: 'posylky', version: 1, created: now(), parcels: d.parcels, parcel_log: d.log};
    if (withKeys) Object.assign(data, {settings: LS.get('settings', {}), theme: LS.get('theme', null), banner: LS.get('banner', null)});
    return data;
  },
  async restore(b) {
    const x = b.data || {};
    if (x.app !== 'posylky' || !Array.isArray(x.parcels)) throw new Error('Це не файл бекапу посилок');
    // бекап з PHP-версії: числа приходять рядками, items — JSON-рядком
    const parcels = x.parcels.map(p => {
      const o = {...p}; delete o.np_raw;
      for (const k of ['id', 'status_code']) if (o[k] != null) o[k] = +o[k];
      for (const k of ['cod_amount', 'announced_price', 'delivery_cost', 'receipt_total', 'weight']) if (o[k] != null) o[k] = +o[k];
      if (typeof o.receipt_items === 'string') try { o.receipt_items = JSON.parse(o.receipt_items); } catch {}
      return o;
    });
    const log = (x.parcel_log || []).map(l => ({...l, id: +l.id, parcel_id: l.parcel_id == null ? null : +l.parcel_id}));
    dbSave({seq: Math.max(0, ...parcels.map(p => p.id)), lseq: Math.max(0, ...log.map(l => l.id)), parcels, log});
    if (x.settings) {
      const s = {};
      for (const k of Object.keys(SETTINGS_FIELDS)) if (x.settings[k] != null) s[k] = x.settings[k];
      LS.set('settings', s);
      if (x.theme) LS.set('theme', x.theme);
      if (x.banner) LS.set('banner', x.banner);
    }
    return {restored: {parcels: parcels.length, settings: !!x.settings}};
  },
};

async function api(a, body, q = '') {
  const fn = BACKEND[a];
  if (!fn) throw new Error('Невідома дія ' + a);
  return {ok: true, ...(await fn.call(BACKEND, body ? JSON.parse(JSON.stringify(body)) : new URLSearchParams(q.replace(/^&/, ''))))};
}

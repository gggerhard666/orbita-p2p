// Проверка PDF-чека через Datagrab (BankPdfBot): https://api.datagrab.ru/
// Ключ — ТОЛЬКО в переменной окружения DATAGRAB_API_KEY (Railway → Variables). В код и логи ключ не попадает.
// Возвращает { verdict, reason, bank, bankName, sum, status, lastChecks, checksLeft, paidUntil }:
//   verdict: recognized | suspicious | unrecognized | unknown | error | not_configured
'use strict';
const API = 'https://api.datagrab.ru';
let banks = null, banksAt = 0;

function flag(v) {
  if (typeof v === 'boolean') return v;
  if (v === 0 || v === 1) return !!v;
  if (typeof v === 'string') return ({ true: true, '1': true, false: false, '0': false })[v.trim().toLowerCase()];
  return undefined;
}
async function readJson(r) {
  if (r.status < 200 || r.status >= 300) throw new Error('http_' + r.status);
  const t = await r.text();
  if (t.length > 256 * 1024) throw new Error('response_too_large');
  return JSON.parse(t);
}
async function bankList() {
  if (banks && Date.now() - banksAt < 3600e3) return banks;
  try {
    const r = await fetch(API + '/get-banks/', { redirect: 'manual', signal: AbortSignal.timeout(10000) });
    const j = await readJson(r);
    if (Array.isArray(j) && j.length && j.length <= 1000 && j.every(b => b && typeof b.id === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(b.id))) { banks = j; banksAt = Date.now(); }
  } catch (e) {}
  return banks;
}

async function check(pdf) {
  const key = (process.env.DATAGRAB_API_KEY || process.env.CHECK_API_KEY || '').trim();
  if (!key) return { verdict: 'not_configured' };
  if (pdf.length > 10 * 1024 * 1024 || !pdf.slice(0, 1024).toString('latin1').trimStart().startsWith('%PDF-')) return { verdict: 'error', reason: 'not_pdf' };
  const t0 = Date.now();
  let data, http = 0;
  try {
    const fd = new FormData();
    fd.append('file', new Blob([pdf], { type: 'application/pdf' }), 'receipt.pdf');
    const u = new URL(API + '/upload.php'); u.searchParams.set('key', key); u.searchParams.set('parse', '1');
    const r = await fetch(u, { method: 'POST', body: fd, redirect: 'manual', signal: AbortSignal.timeout(120000) });
    http = r.status; data = await readJson(r);
  } catch (e) { return { verdict: 'error', reason: (e && e.name === 'TimeoutError') ? 'timeout' : String(e && e.message || 'network').replace(/key=[^&\s]+/g, 'key=***').slice(0, 60), http, ms: Date.now() - t0 }; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { verdict: 'error', reason: 'bad_json', http };
  const code = typeof data.result === 'string' ? data.result.trim() : '';
  const fake = flag(data.is_fake), mod = flag(data.is_mod), unrec = flag(data.is_unrec);
  const cd = data.check_data && typeof data.check_data === 'object' ? data.check_data : {};
  const out = {
    bank: code, sum: cd.sum != null ? parseFloat(String(cd.sum).replace(',', '.').replace(/[^\d.]/g, '')) : null,
    status: typeof data.status === 'string' ? data.status : '', lastChecks: +data.last_checks || 0,
    checksLeft: data.checks_remaining, paidUntil: data.paid_until, doc: typeof cd.document === 'string' ? cd.document : (typeof cd.doc_id === 'string' ? cd.doc_id : ''),
    http, ms: Date.now() - t0,
  };
  if (['forbidden', 'unpaid', 'error'].includes(code)) return { ...out, verdict: 'error', reason: code };
  if (['fake', 'mod', 'size'].includes(code) || fake || mod) return { ...out, verdict: 'suspicious', reason: code === 'size' ? 'size' : (fake || code === 'fake') ? 'fake' : 'mod' };
  if (code === 'unrec' || unrec) return { ...out, verdict: 'unrecognized', reason: 'unrec' };
  if (!code || fake === undefined || mod === undefined || unrec === undefined) return { ...out, verdict: 'unknown', reason: 'no_flags' };
  const list = await bankList();
  if (!list) return { ...out, verdict: 'unknown', reason: 'no_bank_list' };
  const b = list.find(x => x.id === code);
  return b ? { ...out, verdict: 'recognized', bankName: b.name || code } : { ...out, verdict: 'unknown', reason: 'unknown_bank' };
}

module.exports = { check, flag };

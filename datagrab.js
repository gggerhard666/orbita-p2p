// Проверка PDF-чека через Datagrab (BankPdfBot): https://api.datagrab.ru/
// Ключ — ТОЛЬКО в переменной окружения DATAGRAB_API_KEY (Railway → Variables). В код и логи ключ не попадает.
// Возвращает { verdict, reason, bank, bankName, sum, status, lastChecks, checksLeft, paidUntil }:
//   verdict: recognized | suspicious | unrecognized | unknown | error | not_configured
'use strict';
const API = 'https://api.datagrab.ru';
let banks = null, banksAt = 0;
// Встроенные названия на случай, если справочник Datagrab не отвечает (Cloudflare иногда режет запросы сервера)
const BANKS = { sber: 'Сбербанк', sberbank: 'Сбербанк', tbank: 'Т-Банк', tinkoff: 'Т-Банк', vtb: 'ВТБ', alfa: 'Альфа-Банк', alfabank: 'Альфа-Банк', ozon: 'Озон Банк', gazprom: 'Газпромбанк', gpb: 'Газпромбанк', raif: 'Райффайзенбанк', raiffeisen: 'Райффайзенбанк', sovcom: 'Совкомбанк', psb: 'ПСБ', vbrr: 'ВБРР', mts: 'МТС Банк', mtsbank: 'МТС Банк', mkb: 'МКБ', yoomoney: 'ЮМани', otp: 'ОТП Банк', pochta: 'Почта Банк', rshb: 'Россельхозбанк', domrf: 'Банк ДОМ.РФ', uralsib: 'Уралсиб', rosbank: 'Росбанк', homecredit: 'Хоум Банк', mbank: 'МБанк', yandex: 'Яндекс Банк', wb: 'Вайлдберриз Банк' };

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
    const r = await fetch(API + '/get-banks/', { redirect: 'manual', headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
    const j = await readJson(r);
    const ok = Array.isArray(j) ? j.filter(b => b && typeof b.id === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(b.id)).slice(0, 1000) : [];
    if (ok.length) { banks = ok; banksAt = Date.now(); } else console.log('Datagrab: справочник банков пустой');
  } catch (e) { console.log('Datagrab: справочник банков недоступен (' + String(e && e.message || e).slice(0, 40) + '), беру встроенный');
  }
  return banks;
}

const str = v => (typeof v === 'string' || typeof v === 'number') ? String(v).replace(/\s+/g, ' ').trim().slice(0, 80) : '';
// Имя отправителя из извлечённых полей чека (как в панели проверки: «Михаил Евгеньевич М.»)
function pickName(cd) {
  for (const k of Object.keys(cd)) {
    if (!/sender|payer|from|fio|name|otprav|plat/i.test(k) || /bank|recip|to_|receiver|poluch/i.test(k)) continue;
    const v = cd[k]; if (typeof v === 'string' && /^[А-ЯЁA-Z][а-яёa-z]+( [А-ЯЁA-Z][а-яёa-z]*\.?){0,3}$/.test(v.trim()) && v.length < 60) return v.trim();
  }
  return '';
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
    bank: code, bankName: BANKS[code.toLowerCase()] || '', sum: cd.sum != null ? parseFloat(String(cd.sum).replace(',', '.').replace(/[^\d.]/g, '')) : null,
    status: typeof data.status === 'string' ? data.status : '', lastChecks: +data.last_checks || 0,
    checksLeft: data.checks_remaining, paidUntil: data.paid_until, doc: typeof cd.document === 'string' ? cd.document : (typeof cd.doc_id === 'string' ? cd.doc_id : ''),
    http, ms: Date.now() - t0,
    who: str(cd.sender_name) || pickName(cd), acc: str(cd.sender_acc), rname: str(cd.receiver_name), rbank: str(cd.receiver_bank), time: str(cd.payment_time), cdKeys: Object.keys(cd).slice(0, 30).join(','),
  };
  if (['forbidden', 'unpaid', 'error'].includes(code)) return { ...out, verdict: 'error', reason: code };
  if (['fake', 'mod', 'size'].includes(code) || fake || mod) return { ...out, verdict: 'suspicious', reason: code === 'size' ? 'size' : (fake || code === 'fake') ? 'fake' : 'mod' };
  if (code === 'unrec' || unrec) return { ...out, verdict: 'unrecognized', reason: 'unrec' };
  if (!code || fake === undefined || mod === undefined || unrec === undefined) return { ...out, verdict: 'unknown', reason: 'no_flags' };
  // Код банка есть и все три флага явно false → чек распознан, признаков подделки нет. Название — из справочника или встроенное.
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(code)) return { ...out, verdict: 'unknown', reason: 'bad_code' };
  const list = await bankList(), b = list && list.find(x => x.id === code);
  return { ...out, verdict: 'recognized', bankName: (b && b.name) || out.bankName || code.toUpperCase() };
}

module.exports = { check, flag };

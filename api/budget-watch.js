// api/budget-watch.js — avisos no celular sobre orçamento (chamado pelo cron da Vercel, ver vercel.json).
//   sem parâmetro (a cada 15 min, 9h–23h): queda depois da subida e campanha chegando no teto
//   ?type=night (23:20): lembrete de voltar pra base
// Cada aviso vai no máximo 1 vez por campanha por dia (controle em push_config/budget_watch).
const admin = require('firebase-admin');
if (!admin.apps.length) {
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  sa.private_key = sa.private_key.replace(/\\n/g, '\n');
  admin.initializeApp({ credential: admin.credential.cert(sa) });
}
const db = admin.firestore();
const push = require('./_push');
const V = 'v25.0', TAX = 1.1215;
const TETO = [[/KIDS 2\b/i, 1300], [/CBO 3\b/i, 900], [/KIDS CBO 4/i, 900], [/GOSTOSURAS CBO 4/i, 450]];
const tetoOf = n => { for (const [r, m] of TETO) if (r.test(n || '')) return m; return null; };
const brl = v => 'R$ ' + (Number(v) || 0).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const short = n => String(n || '').split('|')[0].replace(/\s*-\s*1-[X\d]+-1.*$/i, '').trim();
const todaySP = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());

async function g(path, params = {}) {
  const r = await fetch(`https://graph.facebook.com/${V}/${path}?` + new URLSearchParams({ ...params, access_token: process.env.META_WRITE_TOKEN }));
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j;
}
const spendToday = async id => Number((((await g(`${id}/insights`, { fields: 'spend', date_preset: 'today' })).data || [])[0] || {}).spend || 0);

module.exports = async (req, res) => {
  const cron = /vercel-cron/i.test(req.headers['user-agent'] || '');
  if (!cron && req.query.pin !== process.env.BUDGET_PIN) return res.status(401).json({ erro: 'só o cron da Vercel' });
  if (!process.env.META_WRITE_TOKEN) return res.status(503).json({ erro: 'META_WRITE_TOKEN não configurado' });
  const day = todaySP(), wRef = db.doc('push_config/budget_watch');
  let w = (await wRef.get()).data() || {}; if (w.day !== day) w = { day, sent: {} };
  const once = async (key, msg) => { if (w.sent[key]) return false; await push.sendAll(db, msg); w.sent[key] = Date.now(); return true; };
  const out = [];
  try {
    if (req.query.type === 'night') {
      const base = ((await db.doc('push_config/budget_base').get()).data() || {}).base || {}, acima = [];
      for (const [id, b] of Object.entries(base)) {
        try {
          const c = await g(id, { fields: 'name,daily_budget,effective_status' });
          if (c.effective_status !== 'ACTIVE' || !c.daily_budget) continue;
          const cur = Number(c.daily_budget) / 100; if (cur > b.daily + 0.009) acima.push(`${short(c.name)} em ${brl(cur)} (base ${brl(b.daily)})`);
        } catch (e) { }
      }
      if (acima.length && await once('night', { title: '↩ Hora de voltar pra base', body: acima.join(' · ') + '. Toque pra abrir.', tag: 'base-' + day, url: '/' })) out.push('night');
    } else {
      // 1) queda depois da subida
      const chg = (await db.doc('push_config/budget_chg').get()).data() || {};
      for (const [id, c] of Object.entries(chg)) {
        if (!c || c.reset || c.spendAt == null || !c.to || !(c.to > c.from)) continue;
        if (new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(c.at)) !== day) continue;
        try {
          const sp = Math.max(0, (await spendToday(id)) - c.spendAt) * TAX; if (sp < 100) continue;
          const snap = await db.collection('sales').where('createdAt', '>=', new Date(c.at)).get();
          let rev = 0;
          snap.forEach(d => { const x = d.data(); if (x.isPaid !== true || !String(x.utm_campaign || '').includes(id)) return; const a = Number(x.amount) || 0; rev += x.fee != null ? a - Number(x.fee) : a * 0.9; });
          const roi = rev / sp, hh = new Date(c.at).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
          const nm = short(((await g(id, { fields: 'name' })) || {}).name);
          if (roi < 1.1 && await once('queda-' + id, { title: `⚠️ ${nm} caiu depois da subida`, body: `Desde a subida das ${hh}: ${brl(sp)} gastos, ROI ${roi.toFixed(2).replace('.', ',')}. Sugestão: ↩ base.`, tag: 'queda-' + id, url: '/' })) out.push('queda ' + nm);
        } catch (e) { out.push('erro ' + id + ': ' + e.message); }
      }
      // 2) chegando no teto (gasto de hoje, lido do sync da Meta no Firebase)
      const md = await db.collection('meta_daily').where('date', '==', day).get(), camp = {};
      md.forEach(d => { for (const [id, c] of Object.entries(d.get('campaigns') || {})) { const o = camp[id] = camp[id] || { name: c.name, sp: 0 }; o.sp += Number(c.spend) || 0; } });
      for (const [id, c] of Object.entries(camp)) {
        const t = tetoOf(c.name); if (!t) continue; const sp = c.sp * TAX;
        if (sp >= t * 0.9 && await once('teto-' + id, { title: `🧱 ${short(c.name)} chegou no teto`, body: `Gasto hoje ${brl(sp)} de R$ ${t} (${Math.round(sp / t * 100)}%). Não subir mais hoje.`, tag: 'teto-' + id, url: '/' })) out.push('teto ' + short(c.name));
      }
    }
    await wRef.set(w);
    return res.json({ ok: true, enviados: out });
  } catch (e) { return res.status(500).json({ erro: e.message, enviados: out }); }
};

// api/budget.js — mudar o orçamento diário das campanhas pela dashboard.
//   POST {pin, get:[campaignId,...]}                 -> orçamento atual de cada campanha (CBO ou ABO)
//   POST {pin, id, pct}                              -> muda o orçamento em pct% (de -50 a +100)
//   POST {pin, action:'testAds'|'adStatus'|'adsetPct', ...} -> painel de teste ABO (só campanhas TESTE/ABO)
//   POST {pin, id, set}                              -> define o orçamento diário em reais (só CBO, de −50% a +100% do atual)
// Variáveis de ambiente na Vercel:
//   META_WRITE_TOKEN   token do usuário do sistema com ads_management (só para orçamento)
//   BUDGET_PIN         PIN que a dashboard pede antes de mudar qualquer orçamento
//   FIREBASE_SERVICE_ACCOUNT (já existe)
// Toda mudança fica registrada na coleção "budget_log".
const admin = require('firebase-admin');
if (!admin.apps.length) {
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  sa.private_key = sa.private_key.replace(/\\n/g, '\n');
  admin.initializeApp({ credential: admin.credential.cert(sa) });
}
const db = admin.firestore();
const crypto = require('crypto');
const V = 'v25.0';
const MIN_CENTS = 600; // R$ 6,00 por dia, abaixo disso a Meta costuma recusar

async function g(path, params = {}, method = 'GET') {
  const tok = process.env.META_WRITE_TOKEN;
  const url = `https://graph.facebook.com/${V}/${path}`;
  const body = new URLSearchParams({ ...params, access_token: tok });
  const r = method === 'GET' ? await fetch(url + '?' + body) : await fetch(url, { method: 'POST', body });
  const j = await r.json();
  if (j.error) throw new Error(j.error.error_user_msg || j.error.message || 'erro da Meta');
  return j;
}
async function info(id) {
  const c = await g(id, { fields: 'name,daily_budget,lifetime_budget,effective_status' });
  if (c.daily_budget) return { id, name: c.name, status: c.effective_status, type: 'cbo', daily: Number(c.daily_budget) / 100 };
  if (c.lifetime_budget) return { id, name: c.name, status: c.effective_status, type: 'lifetime', daily: null };
  const a = await g(`${id}/adsets`, { fields: 'id,name,daily_budget,effective_status', limit: '100' });
  const sets = (a.data || []).filter(x => x.daily_budget && ['ACTIVE', 'IN_PROCESS', 'WITH_ISSUES'].includes(x.effective_status));
  return { id, name: c.name, status: c.effective_status, type: 'abo', daily: sets.reduce((s, x) => s + Number(x.daily_budget) / 100, 0), adsets: sets.map(x => ({ id: x.id, name: x.name, daily: Number(x.daily_budget) / 100 })) };
}
async function spendToday(id) { try { const r = await g(`${id}/insights`, { fields: 'spend', date_preset: 'today' }); return Number(((r.data || [])[0] || {}).spend || 0); } catch (e) { return null; } }
async function freq7(id) { try { const r = await g(`${id}/insights`, { fields: 'frequency', date_preset: 'last_7d' }); return Number(((r.data || [])[0] || {}).frequency || 0) || null; } catch (e) { return null; } }
const chgRef = () => db.doc('push_config/budget_chg'); // última mudança de orçamento por campanha (para o "desde a subida")
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ erro: 'use POST' });
  if (!process.env.META_WRITE_TOKEN || !process.env.BUDGET_PIN) return res.status(503).json({ erro: 'Controle de orçamento ainda não configurado na Vercel (META_WRITE_TOKEN e BUDGET_PIN).' });
  try {
    const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    // trava contra tentativa de adivinhar o PIN: 8 erros em 15 min bloqueia
    const lockRef = db.doc('push_config/budget_lock'), lock = (await lockRef.get()).data() || {};
    const recent = (lock.fails || []).filter(t => Date.now() - t < 15 * 6e4);
    if (recent.length >= 8) return res.status(429).json({ erro: 'Muitas tentativas de PIN. Espere 15 minutos.' });
    if (!same(String(b.pin || '').trim(), process.env.BUDGET_PIN)) { await lockRef.set({ fails: [...recent, Date.now()] }); return res.status(403).json({ erro: 'PIN errado' }); }

    if (Array.isArray(b.get)) {
      const ids = b.get.map(String).filter(x => /^\d{6,}$/.test(x)).slice(0, 25);
      const out = {};
      await Promise.all(ids.map(async id => { try { out[id] = await info(id); out[id].freq = await freq7(id) } catch (e) { out[id] = { id, erro: e.message } } }));
      return res.json({ ok: true, budgets: out });
    }

    // base do dia: salvar os orçamentos atuais como base e voltar tudo pra base (ex.: 23:30)
    if (b.action === 'getBase') { const d = (await db.doc('push_config/budget_base').get()).data() || {}; const chg = (await chgRef().get()).data() || {}; return res.json({ ok: true, at: d.at || null, base: d.base || {}, chg }); }
    if (b.action === 'saveBase') {
      const ids = (b.ids || []).map(String).filter(x => /^\d{6,}$/.test(x)).slice(0, 25), base = {};
      await Promise.all(ids.map(async id => { try { const c = await info(id); if (c.type === 'cbo') base[id] = { type: 'cbo', name: c.name, daily: c.daily }; else if (c.type === 'abo') base[id] = { type: 'abo', name: c.name, daily: c.daily, adsets: c.adsets.map(s => ({ id: s.id, daily: s.daily })) }; } catch (e) {} }));
      const at = Date.now(); await db.doc('push_config/budget_base').set({ at, base });
      await db.collection('budget_log').add({ at, action: 'saveBase', base });
      return res.json({ ok: true, at, base });
    }
    if (b.action === 'reset') {
      const d = (await db.doc('push_config/budget_base').get()).data() || {}, base = d.base || {}, out = [];
      if (!Object.keys(base).length) return res.status(400).json({ erro: 'Nenhuma base salva ainda.' });
      for (const [id, bs] of Object.entries(base).filter(([k]) => !b.id || k === String(b.id))) {
        try {
          const cur = await info(id);
          if (cur.type === 'cbo' && bs.type === 'cbo') {
            const to = Math.max(MIN_CENTS, Math.round(bs.daily * 100));
            if (Math.round(cur.daily * 100) !== to) { await g(id, { daily_budget: String(to) }, 'POST'); out.push({ id, name: cur.name, from: cur.daily, to: to / 100 }); }
          } else if (cur.type === 'abo' && bs.type === 'abo') {
            let ch = 0;
            for (const s of bs.adsets) { const cs = cur.adsets.find(x => x.id === s.id); if (!cs) continue; const to = Math.max(MIN_CENTS, Math.round(s.daily * 100)); if (Math.round(cs.daily * 100) !== to) { await g(s.id, { daily_budget: String(to) }, 'POST'); ch++; } }
            if (ch) out.push({ id, name: cur.name, from: cur.daily, to: bs.daily });
          }
        } catch (e) { out.push({ id, name: bs.name, erro: e.message }); }
      }
      const rs = {}; out.filter(x => !x.erro).forEach(x => { rs[x.id] = { at: Date.now(), reset: true, to: x.to }; }); if (Object.keys(rs).length) await chgRef().set(rs, { merge: true });
      await db.collection('budget_log').add({ at: Date.now(), action: 'reset', changes: out });
      return res.json({ ok: true, changes: out });
    }

    // painel de teste (ABO): orçamento do conjunto e pausar/ativar anúncio — só em campanhas com TESTE ou ABO no nome
    const isTest = n => /TESTE|\bABO\b/i.test(n || '');
    if (b.action === 'testAds') {
      const ids = (b.ads || []).map(String).filter(x => /^\d{6,}$/.test(x)).slice(0, 50), out = {};
      if (ids.length) {
        const r = await g('', { ids: ids.join(','), fields: 'status,effective_status,campaign{name},adset{id,daily_budget,status}' });
        for (const [k, a] of Object.entries(r)) { if (!a || !isTest(a.campaign && a.campaign.name)) continue; const s = a.adset || {}; out[k] = { status: a.status, eff: a.effective_status, adset: s.id || null, daily: s.daily_budget ? Number(s.daily_budget) / 100 : null, adsetStatus: s.status || null }; }
      }
      return res.json({ ok: true, ads: out });
    }
    if (b.action === 'adStatus' || b.action === 'adsetPct') {
      const ad = String(b.ad || '');
      if (!/^\d{6,}$/.test(ad)) return res.status(400).json({ erro: 'anúncio inválido' });
      const a = await g(ad, { fields: 'name,status,campaign{name},adset{id,name,daily_budget,status}' });
      if (!isTest(a.campaign && a.campaign.name)) return res.status(400).json({ erro: 'Só funciona em campanha com TESTE ou ABO no nome.' });
      const s = a.adset || {}, key = b.action === 'adStatus' ? 'ad_' + ad : 'as_' + s.id;
      const lastRef = db.doc('push_config/budget_last'), lastAt = ((await lastRef.get()).data() || {})[key] || 0;
      if (Date.now() - lastAt < 30e3) return res.status(429).json({ erro: 'Espere 30 segundos entre mudanças no mesmo anúncio.' });
      if (b.action === 'adStatus') {
        const to = b.status === 'ACTIVE' ? 'ACTIVE' : b.status === 'PAUSED' ? 'PAUSED' : null;
        if (!to) return res.status(400).json({ erro: 'status inválido' });
        await g(ad, { status: to }, 'POST');
        await lastRef.set({ [key]: Date.now() }, { merge: true });
        await db.collection('budget_log').add({ at: Date.now(), action: 'adStatus', ad, name: a.name, campaign: a.campaign.name, from: a.status, to });
        return res.json({ ok: true, status: to });
      }
      if (!s.daily_budget) return res.status(400).json({ erro: 'Esse conjunto não tem orçamento próprio (o orçamento está na campanha).' });
      const pct = Number(b.pct);
      if (!isFinite(pct) || pct === 0 || pct > 100.01 || pct < -50.01) return res.status(400).json({ erro: 'Por segurança: no máximo +100% ou −50% por vez.' });
      const from = Number(s.daily_budget), to = Math.max(MIN_CENTS, Math.round(from * (1 + pct / 100)));
      await g(s.id, { daily_budget: String(to) }, 'POST');
      await lastRef.set({ [key]: Date.now() }, { merge: true });
      await db.collection('budget_log').add({ at: Date.now(), action: 'adsetPct', ad, adset: s.id, name: a.name, campaign: a.campaign.name, from: from / 100, to: to / 100, pct });
      return res.json({ ok: true, adset: s.id, from: from / 100, to: to / 100 });
    }

    const id = String(b.id || '');
    if (!/^\d{6,}$/.test(id)) return res.status(400).json({ erro: 'campanha inválida' });
    const lastRef = db.doc('push_config/budget_last'), lastAt = ((await lastRef.get()).data() || {})[id] || 0;
    if (Date.now() - lastAt < 60e3) return res.status(429).json({ erro: 'Espere 1 minuto entre mudanças na mesma campanha.' });
    const cur = await info(id);
    if (cur.type === 'lifetime') return res.status(400).json({ erro: 'Campanha com orçamento total (vitalício) — mude pelo Gerenciador.' });
    let pct = b.pct != null ? Number(b.pct) : null;
    if (b.set != null) {
      if (cur.type !== 'cbo') return res.status(400).json({ erro: 'Valor exato só em campanha CBO. Use os botões de %.' });
      pct = (Number(b.set) / cur.daily - 1) * 100;
    }
    if (!isFinite(pct) || pct === 0) return res.status(400).json({ erro: 'mudança inválida' });
    if (pct > 100.01 || pct < -50.01) return res.status(400).json({ erro: 'Por segurança: no máximo +100% ou −50% por vez.' });
    const spendAt = await spendToday(id);
    const f = 1 + pct / 100, changes = [];
    if (cur.type === 'cbo') {
      const to = Math.max(MIN_CENTS, Math.round(cur.daily * 100 * f));
      await g(id, { daily_budget: String(to) }, 'POST');
      changes.push({ id, from: cur.daily, to: to / 100 });
    } else {
      if (!cur.adsets.length) return res.status(400).json({ erro: 'Nenhum conjunto ativo com orçamento diário.' });
      for (const s of cur.adsets) { const to = Math.max(MIN_CENTS, Math.round(s.daily * 100 * f)); await g(s.id, { daily_budget: String(to) }, 'POST'); changes.push({ id: s.id, name: s.name, from: s.daily, to: to / 100 }); }
    }
    await lastRef.set({ [id]: Date.now() }, { merge: true });
    const after = await info(id);
    await chgRef().set({ [id]: { at: Date.now(), from: cur.daily, to: after.daily, spendAt, reset: false } }, { merge: true });
    await db.collection('budget_log').add({ at: Date.now(), campaign: id, name: cur.name, type: cur.type, from: cur.daily, to: after.daily, pct: Math.round(pct * 10) / 10, changes });
    return res.json({ ok: true, from: cur.daily, to: after.daily, budget: after });
  } catch (e) { return res.status(500).json({ erro: e.message }) }
};

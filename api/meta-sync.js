// api/meta-sync.js — puxa gasto, cliques, impressões, IC e vídeo da Meta e grava em "meta_daily" (Firestore).
// Também confere a conta e manda ALERTAS no celular (conta com problema, saldo/limite acabando,
// campanha ativa que parou de gastar e CPA acima do teto). Roda a cada ~10 min (agendador do GitHub + dashboard aberta).
// O token da Meta fica só no servidor.
//
// Variáveis de ambiente na Vercel:
//   META_TOKEN          token com permissão ads_read
//   META_AD_ACCOUNTS    contas de anúncio separadas por vírgula, ex.: act_123456789,act_987654321
//   SYNC_KEY            (opcional) senha para forçar uma sincronização na hora com ?force=1&k=SENHA
//   META_CAMPAIGN_RULES (opcional) regra por nome de campanha, ex.: "nanna=receitinhas-nanna;secretas=lp-receitas"
//   FIREBASE_SERVICE_ACCOUNT (já existe, é a mesma do webhook)
const admin = require('firebase-admin');
if (!admin.apps.length) {
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  sa.private_key = sa.private_key.replace(/\\n/g, '\n');
  admin.initializeApp({ credential: admin.credential.cert(sa) });
}
const db = admin.firestore();
const push = require('./_push');
const V = 'v25.0';
const TZ = -3; // São Paulo
const TAX = 0.1215; // imposto da Meta no Brasil

const dk = d => new Date(d.getTime() + TZ * 36e5).toISOString().slice(0, 10);
const IC_TYPES = ['omni_initiated_checkout', 'offsite_conversion.fb_pixel_initiate_checkout', 'initiate_checkout'];
const act = (arr, types) => { let best = 0; for (const t of types) { const a = (arr || []).find(x => x.action_type === t); if (a) best = Math.max(best, Number(a.value) || 0); } return best; };
const vid = arr => { let t = 0; for (const a of arr || []) t += Number(a.value) || 0; return t; }; // campos de vídeo vêm como lista de ações
const adIdFrom = s => { const m = String(s || '').match(/\|(\d{6,})/); return m ? m[1] : null; };
const brl = v => 'R$ ' + (Number(v) || 0).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const pretty = k => String(k).replace(/^lp[-_]/, '').replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

async function graphOne(path, params) {
  const r = await fetch(`https://graph.facebook.com/${V}/${path}?` + new URLSearchParams({ ...params, access_token: process.env.META_TOKEN }));
  const j = await r.json(); if (j.error) throw new Error('Meta: ' + j.error.message); return j;
}
async function graph(path, params) {
  const out = []; let url = `https://graph.facebook.com/${V}/${path}?` + new URLSearchParams({ ...params, access_token: process.env.META_TOKEN });
  for (let i = 0; url && i < 30; i++) {
    const r = await fetch(url); const j = await r.json();
    if (j.error) throw new Error('Meta: ' + j.error.message);
    out.push(...(j.data || [])); url = j.paging && j.paging.next;
  }
  return out;
}

// anúncio -> oferta: aprendido das visitas/vendas (a UTM utm_content traz o id do anúncio) e guardado em cache
async function adMap(unknownIds) {
  const ref = db.doc('meta_sync/admap'); const snap = await ref.get(); const map = snap.exists ? snap.get('map') || {} : {};
  const missing = unknownIds.filter(id => !map[id]);
  const last = snap.exists ? snap.get('scannedAt') || 0 : 0;
  // relê quando aparece anúncio novo (no máx. a cada 30 min) e, de 2 em 2 horas, atualiza tudo (anúncio que mudou de site/oferta)
  if ((missing.length && Date.now() - last > 30 * 6e4) || Date.now() - last > 2 * 36e5) {
    const since = new Date(Date.now() - 3 * 864e5);
    const [ss, vs] = await Promise.all([
      db.collection('lp_sessions').where('lastActivity', '>=', since).select('product', 'utm_content').get(),
      db.collection('sales').where('createdAt', '>=', since).select('product', 'utm_content').get(),
    ]);
    [...ss.docs, ...vs.docs].forEach(d => { const id = adIdFrom(d.get('utm_content')); const p = d.get('product'); if (id && p && p !== 'teste') map[id] = p; });
    await ref.set({ map, scannedAt: Date.now() });
  }
  return map;
}
const rules = String(process.env.META_CAMPAIGN_RULES || '').split(';').map(x => x.split('=')).filter(x => x.length === 2).map(([k, v]) => [new RegExp(k.trim(), 'i'), v.trim()]);

// ---------------- ALERTAS ----------------
const ACC_STATUS = { 2: 'conta DESATIVADA', 3: 'pagamento pendente (conta sem pagar)', 7: 'em análise de risco', 8: 'acerto de pagamento pendente', 9: 'em período de carência', 100: 'fechamento pendente', 101: 'conta fechada' };
const parseMoney = s => { const m = String(s || '').match(/R\$\s*([\d.]+,\d{2})/); return m ? Number(m[1].replace(/\./g, '').replace(',', '.')) : null; };

async function alerts({ accounts, rows, docs, today, yest }) {
  const ref = db.doc('meta_sync/alerts'); const snap = await ref.get(); const st = snap.exists ? snap.data() : {};
  const sent = st.day === today ? (st.sent || {}) : {};
  const camp = st.camp || {};
  const cfg = (await db.doc('push_config/alerts').get()).data() || {};
  const msgs = [];
  const send = (key, title, body) => { if (sent[key]) return; sent[key] = Date.now(); msgs.push({ title, body, tag: 'alerta-' + key, url: '/' }); };
  const now = Date.now(), hour = new Date(now + TZ * 36e5).getUTCHours();

  // gasto de ontem (com imposto) para saber quanto a conta gasta por dia
  const spentYest = rows.filter(r => r.date_start === yest).reduce((t, r) => t + (Number(r.spend) || 0), 0) * (1 + TAX);
  const spentToday = rows.filter(r => r.date_start === today).reduce((t, r) => t + (Number(r.spend) || 0), 0) * (1 + TAX);
  const perDay = Math.max(spentYest, spentToday);

  // 1) conta de anúncio com problema / saldo ou limite acabando
  for (const a of accounts) {
    let info; try { info = await graphOne(a, { fields: 'name,account_status,amount_spent,spend_cap,funding_source_details' }); } catch (e) { console.error('conta', e.message); continue; }
    const nm = info.name || a;
    if (info.account_status && info.account_status !== 1)
      send('acc-' + a + '-' + info.account_status, '🚨 Conta de anúncio com problema', `${nm}: ${ACC_STATUS[info.account_status] || 'status ' + info.account_status}. Abra o Gerenciador de Anúncios.`);
    const limitLow = Math.max(150, perDay * 0.3);
    const bal = parseMoney(info.funding_source_details && info.funding_source_details.display_string); // conta pré-paga: "Saldo disponível (R$ 123,45 BRL)"
    if (bal != null && bal < limitLow)
      send('bal-' + a + '-' + (bal < limitLow / 3 ? 2 : 1), '💳 Saldo da conta acabando', `${nm}: restam ${brl(bal)} de saldo. Você gasta cerca de ${brl(perDay)} por dia.`);
    const cap = Number(info.spend_cap) || 0;
    if (cap > 0) {
      const left = (cap - (Number(info.amount_spent) || 0)) / 100;
      if (left < limitLow) send('cap-' + a + '-' + (left < limitLow / 3 ? 2 : 1), '💳 Limite de gastos perto do fim', `${nm}: faltam ${brl(left)} para bater o limite de gastos da conta.`);
    }
  }

  // 2) campanha ativa que parou de gastar (só entre 8h e 23h, se já gastou hoje)
  const byCamp = {};
  rows.filter(r => r.date_start === today).forEach(r => { const c = byCamp[r.campaign_id] = byCamp[r.campaign_id] || { name: r.campaign_name, spend: 0 }; c.spend += Number(r.spend) || 0; });
  const cand = [];
  for (const [id, c] of Object.entries(byCamp)) {
    const prev = camp[id];
    if (!prev || prev.day !== today || c.spend > prev.spend + 0.01) camp[id] = { day: today, spend: c.spend, t: now };
    else if (now - prev.t > 75 * 6e4 && c.spend >= 20 && hour >= 8 && hour <= 23) cand.push([id, c]);
  }
  for (const id of Object.keys(camp)) if (camp[id].day !== today && camp[id].day !== yest) delete camp[id];
  if (cand.length) {
    const active = new Set();
    for (const a of accounts) {
      try { (await graph(`${a}/campaigns`, { fields: 'id,effective_status', limit: '500', filtering: JSON.stringify([{ field: 'effective_status', operator: 'IN', value: ['ACTIVE'] }]) })).forEach(c => active.add(c.id)); } catch (e) { console.error('campanhas', e.message); }
    }
    for (const [id, c] of cand) if (active.has(id))
      send('stop-' + id, '⏸️ Campanha parou de gastar', `${c.name.split('|')[0].trim()} está ativa, mas não gasta há mais de 1 hora (gastou ${brl(c.spend * (1 + TAX))} hoje). Pode ser orçamento, anúncio reprovado ou problema na conta.`);
  }

  // 3) CPA acima do teto (definido na dashboard)
  const cpaMax = Number(cfg.cpaMax) || 0;
  if (cpaMax > 0) {
    const start = new Date(Date.parse(today + 'T00:00:00-03:00'));
    const vs = await db.collection('sales').where('createdAt', '>=', start).select('product', 'isPaid', 'isUpsell').get();
    const n = {}; vs.docs.forEach(d => { if (d.get('isPaid') === true && !d.get('isUpsell')) n[d.get('product')] = (n[d.get('product')] || 0) + 1; });
    for (const d of Object.values(docs)) {
      if (d.date !== today || d.product === 'sem-oferta') continue;
      const sp = d.spend * (1 + TAX), k = n[d.product] || 0;
      if (sp < cpaMax * 1.5) continue; // ainda é cedo para julgar
      const cpa = k ? sp / k : Infinity;
      if (cpa > cpaMax) send('cpa-' + d.product, '📉 CPA acima do teto', `${pretty(d.product)}: ${k ? 'CPA hoje ' + brl(cpa) : 'nenhuma venda ainda'} · teto ${brl(cpaMax)} · gasto ${brl(sp)} com imposto.`);
    }
  }

  await ref.set({ day: today, sent, camp, checkedAt: now });
  for (const m of msgs) await push.sendAll(db, m).catch(e => console.error('push alerta', e));
  return msgs.length;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  // Sem senha: qualquer chamada só consegue pedir uma atualização (no máximo 1 a cada 4 min). Nada é devolvido além de um resumo.
  const forced = req.query.force && process.env.SYNC_KEY && req.query.k === process.env.SYNC_KEY;
  try {
    const st = db.doc('meta_sync/status'); const s = await st.get();
    if (s.exists && Date.now() - (s.get('at') || 0) < 4 * 6e4 && !forced) return res.json({ skip: 'sincronizado há menos de 4 min' });
    await st.set({ at: Date.now() }, { merge: true });

    const today = dk(new Date()), yest = dk(new Date(Date.now() - 864e5));
    const base = { level: 'ad', time_increment: '1', time_range: JSON.stringify({ since: yest, until: today }), limit: '500' };
    const F = 'ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,spend,impressions,clicks,inline_link_clicks,actions,' +
      'video_play_actions,video_p25_watched_actions,video_p50_watched_actions,video_p75_watched_actions,video_p100_watched_actions,video_avg_time_watched_actions,video_thruplay_watched_actions';
    const accounts = String(process.env.META_AD_ACCOUNTS || '').split(',').map(x => x.trim()).filter(Boolean);
    let rows = [], hrs = [];
    for (const a of accounts) {
      rows.push(...await graph(`${a}/insights`, { ...base, fields: F }));
      hrs.push(...await graph(`${a}/insights`, { ...base, fields: 'ad_id,spend,impressions,inline_link_clicks,actions', breakdowns: 'hourly_stats_aggregated_by_advertiser_time_zone' }));
    }
    const map = await adMap([...new Set(rows.map(r => r.ad_id))]);
    const prodOf = r => map[r.ad_id] || (rules.find(([re]) => re.test(r.campaign_name || '')) || [])[1] || 'sem-oferta';
    const adProd = {}; rows.forEach(r => adProd[r.ad_id] = prodOf(r));

    const docs = {};
    const D = (p, d) => docs[p + '_' + d] = docs[p + '_' + d] || { product: p, date: d, spend: 0, impressions: 0, clicks: 0, linkClicks: 0, ic: 0, lpv: 0, campaigns: {}, adsets: {}, ads: {},
      hours: { spend: Array(24).fill(0), impressions: Array(24).fill(0), linkClicks: Array(24).fill(0), ic: Array(24).fill(0) } };
    for (const r of rows) {
      const o = D(adProd[r.ad_id], r.date_start), sp = Number(r.spend) || 0, ic = act(r.actions, IC_TYPES), lc = +r.inline_link_clicks || 0, im = +r.impressions || 0;
      o.spend += sp; o.impressions += im; o.clicks += +r.clicks || 0; o.linkClicks += lc; o.ic += ic; o.lpv += act(r.actions, ['landing_page_view']);
      const c = o.campaigns[r.campaign_id] = o.campaigns[r.campaign_id] || { name: r.campaign_name, spend: 0, ic: 0, linkClicks: 0 }; c.spend += sp; c.ic += ic; c.linkClicks += lc;
      const s = o.adsets[r.adset_id] = o.adsets[r.adset_id] || { name: r.adset_name, campaign: r.campaign_name, spend: 0, ic: 0, linkClicks: 0, impressions: 0 }; s.spend += sp; s.ic += ic; s.linkClicks += lc; s.impressions += im;
      const play = vid(r.video_play_actions);
      o.ads[r.ad_id] = { name: r.ad_name, campaign: r.campaign_name, adset: r.adset_id || '', adsetName: r.adset_name || '', spend: sp, ic, linkClicks: lc, impressions: im,
        ...(play ? { v3: act(r.actions, ['video_view']), vplay: play, v25: vid(r.video_p25_watched_actions), v50: vid(r.video_p50_watched_actions), v75: vid(r.video_p75_watched_actions),
          v100: vid(r.video_p100_watched_actions), vthru: vid(r.video_thruplay_watched_actions), vavg: vid(r.video_avg_time_watched_actions) } : {}) };
    }
    for (const h of hrs) {
      const p = adProd[h.ad_id] || 'sem-oferta', o = D(p, h.date_start), hr = parseInt(String(h.hourly_stats_aggregated_by_advertiser_time_zone).slice(0, 2), 10);
      if (isNaN(hr)) continue;
      o.hours.spend[hr] += Number(h.spend) || 0; o.hours.impressions[hr] += +h.impressions || 0; o.hours.linkClicks[hr] += +h.inline_link_clicks || 0; o.hours.ic[hr] += act(h.actions, IC_TYPES);
    }
    const batch = db.batch(), now = admin.firestore.FieldValue.serverTimestamp();
    const old = await db.collection('meta_daily').where('date', 'in', [yest, today]).get();
    old.docs.forEach(d => { if (!docs[d.id]) batch.delete(d.ref); }); // tira sobras (ex.: anúncio que mudou de oferta)
    Object.entries(docs).forEach(([id, d]) => batch.set(db.collection('meta_daily').doc(id), { ...d, updatedAt: now }));
    await batch.commit();

    let avisos = 0;
    try { avisos = await alerts({ accounts, rows, docs, today, yest }); } catch (e) { console.error('alertas', e); }
    res.json({ ok: true, anuncios: rows.length, documentos: Object.keys(docs).length, semOferta: rows.filter(r => adProd[r.ad_id] === 'sem-oferta').length, alertas: avisos });
  } catch (e) {
    console.error(e); res.status(500).json({ erro: String(e.message || e) });
  }
};

// api/expenses.js — despesas fora dos anúncios (plataformas, ferramentas, equipe…) para o lucro da dashboard.
//   GET                          -> { items:[...], hasPin }
//   POST {pin, add:{...}}        -> cria   (name, amount, date YYYY-MM-DD, type 'once'|'monthly', product '' = geral, until?)
//   POST {pin, del:id}           -> apaga
//   POST {pin, end:{id,until}}   -> encerra uma despesa mensal na data
// O primeiro POST define o PIN (guardado só como hash). Depois, só quem sabe o PIN altera.
const admin = require('firebase-admin');
if (!admin.apps.length) {
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  sa.private_key = sa.private_key.replace(/\\n/g, '\n');
  admin.initializeApp({ credential: admin.credential.cert(sa) });
}
const db = admin.firestore();
const crypto = require('crypto');
const hash = s => crypto.createHash('sha256').update('despesas:' + String(s)).digest('hex');
const isDay = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  try {
    const cfgRef = db.doc('push_config/expenses');
    const cfg = (await cfgRef.get()).data() || {};
    if (req.method === 'GET') {
      const sn = await db.collection('expenses').get();
      return res.json({ items: sn.docs.map(d => ({ id: d.id, ...d.data() })), hasPin: !!cfg.pin });
    }
    if (req.method !== 'POST') return res.status(405).json({ erro: 'método' });
    const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const pin = String(b.pin || '').trim();
    if (pin.length < 4) return res.status(400).json({ erro: 'PIN de 4 dígitos ou mais' });
    if (!cfg.pin) await cfgRef.set({ pin: hash(pin), createdAt: Date.now() });
    else if (cfg.pin !== hash(pin)) return res.status(403).json({ erro: 'PIN errado' });

    if (b.add) {
      const a = b.add, amount = Math.round((Number(a.amount) || 0) * 100) / 100;
      const name = String(a.name || '').trim().slice(0, 80);
      if (!name || !(amount > 0) || amount > 1e6 || !isDay(a.date)) return res.status(400).json({ erro: 'preencha nome, valor e data' });
      const doc = { name, amount, date: a.date, type: a.type === 'monthly' ? 'monthly' : 'once',
        product: String(a.product || '').slice(0, 40), until: isDay(a.until) ? a.until : '', createdAt: Date.now() };
      const ref = await db.collection('expenses').add(doc);
      return res.json({ ok: true, id: ref.id });
    }
    if (b.del) { await db.collection('expenses').doc(String(b.del)).delete(); return res.json({ ok: true }); }
    if (b.end && b.end.id && isDay(b.end.until)) { await db.collection('expenses').doc(String(b.end.id)).set({ until: b.end.until }, { merge: true }); return res.json({ ok: true }); }
    return res.json({ ok: true, pinOk: true });
  } catch (e) {
    console.error(e); return res.status(500).json({ erro: String(e.message || e) });
  }
};

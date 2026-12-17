import express from 'express';
import { q } from '../db/index.js';
import { requireAuth } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { effectivePrice } from '../lib/pricing.js';
import { dictionaryBrief } from '../lib/network-advice.js';

// كتالوج الخدمات: عرض موحّد لكل الحسابات، وبيظهر سعر مقدم الخدمة لو الحساب لمقدم خدمة
export default function catalogRoutes(db) {
  const r = express.Router();
  r.use(requireAuth);
  r.use(requirePerm('catalog', 'view'));

  r.get('/', (req, res) => {
    const search = String(req.query.q || '').trim();
    const category = String(req.query.category || '').trim();
    let sql = `SELECT s.*,
                 (SELECT COUNT(*) FROM price_list_items pl WHERE pl.service_id = s.id AND pl.active = 1) AS provider_prices,
                 (SELECT COUNT(*) FROM approval_requests ar WHERE ar.service_id = s.id) AS requests_count
               FROM services s WHERE s.active = 1`;
    const params = [];
    if (category) { sql += ' AND s.category = ?'; params.push(category); }
    if (search) { sql += ' AND (s.name LIKE ? OR s.code LIKE ? OR s.category LIKE ?)'; params.push(`%${search}%`, `%${search}%`, `%${search}%`); }
    sql += ' ORDER BY s.category, s.name';
    const services = q.all(db, sql, ...params);

    const categories = q.all(db, `SELECT category, COUNT(*) AS c FROM services WHERE active = 1 GROUP BY category ORDER BY category`);
    const isProvider = req.user.role === 'provider' && req.user.provider_id;
    const rows = services.map((s) => ({
      service: s,
      myPrice: isProvider ? effectivePrice(db, req.user.provider_id, s.id, s.contract_price_piasters).price : null,
    }));
    const totals = q.get(db, `SELECT COUNT(*) AS services,
        COUNT(DISTINCT category) AS categories,
        (SELECT COUNT(*) FROM price_list_items WHERE active = 1) AS prices
      FROM services WHERE active = 1`);
    res.render('catalog/index', {
      title: 'كتالوج الخدمات',
      rows, categories, totals: totals || {},
      dictionary: dictionaryBrief(db),
      search, category, isProvider,
    });
  });

  return r;
}

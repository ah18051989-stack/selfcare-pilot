import { q } from '../db/index.js';

export const PROVIDER_TYPES = {
  hospital: 'مستشفى',
  clinic: 'عيادة',
  lab: 'معمل',
  pharmacy: 'صيدلية',
  scan: 'مركز أشعة',
  doctor: 'طبيب',
};

// المستشفيات والعيادات اللي ينفع يكون تحتها أطباء
export const PARENT_TYPES = ['hospital', 'clinic'];

// كل مقدمي الخدمة اللي الحساب بيشوفهم: نفسه + الأطباء التابعين له
export function providerScope(db, providerId) {
  const rows = q.all(db, 'SELECT id FROM providers WHERE id = ? OR parent_id = ?', providerId, providerId);
  return rows.map((r) => Number(r.id));
}

export function priceRow(db, providerId, serviceId) {
  return q.get(db, `SELECT * FROM price_list_items
                    WHERE provider_id = ? AND service_id = ? AND active = 1`, providerId, serviceId);
}

// سعر الخدمة عند مقدم الخدمة:
// 1) سعر في قائمته 2) سعر المستشفى/العيادة التابع لها 3) سعر التعاقد العام للخدمة
export function effectivePrice(db, providerId, serviceId, fallbackPiasters) {
  const own = priceRow(db, providerId, serviceId);
  if (own && Number(own.price_piasters) > 0) {
    return { price: Number(own.price_piasters), source: 'provider', item: own };
  }
  const parent = q.get(db, 'SELECT parent_id FROM providers WHERE id = ?', providerId);
  if (parent && parent.parent_id) {
    const inherited = priceRow(db, Number(parent.parent_id), serviceId);
    if (inherited && Number(inherited.price_piasters) > 0) {
      return { price: Number(inherited.price_piasters), source: 'parent', item: inherited };
    }
  }
  return { price: Number(fallbackPiasters), source: 'contract', item: null };
}

export const PRICE_SOURCE_LABEL = {
  provider: 'قائمة أسعار مقدم الخدمة',
  parent: 'قائمة أسعار المستشفى التابع لها',
  contract: 'سعر التعاقد العام',
};

// قائمة أسعار مقدم خدمة: كل الخدمات المتاحة بالسعر الفعلي ومصدره
export function priceListFor(db, providerId) {
  const services = q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name');
  return services.map((s) => {
    const eff = effectivePrice(db, providerId, s.id, s.contract_price_piasters);
    const own = eff.source === 'provider' ? eff.item : null;
    return {
      service: s,
      price: eff.price,
      source: eff.source,
      item: eff.item,
      own: Boolean(own),
      diff: eff.price - Number(s.contract_price_piasters),
    };
  });
}

// خريطة الأسعار للفورمات: { serviceId: { providerId: piasters } }
export function priceMatrix(db) {
  const rows = q.all(db, `SELECT provider_id, service_id, price_piasters FROM price_list_items WHERE active = 1`);
  const matrix = {};
  for (const r of rows) {
    const s = String(r.service_id);
    matrix[s] = matrix[s] || {};
    matrix[s][String(r.provider_id)] = Number(r.price_piasters);
  }
  return matrix;
}

export function providerLabel(row) {
  if (!row) return '';
  const type = PROVIDER_TYPES[row.type] || row.type;
  return row.specialty ? `${row.name} — ${row.specialty}` : `${row.name} (${type})`;
}

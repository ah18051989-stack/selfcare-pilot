import { q } from '../db/index.js';

export const PROVIDER_TYPES = {
  hospital: 'Hospital',
  clinic: 'Clinic',
  lab: 'Lab',
  pharmacy: 'Pharmacy',
  scan: 'Imaging centre',
  doctor: 'Doctor',
};

// Hospitals and clinics that can have doctors under them
export const PARENT_TYPES = ['hospital', 'clinic'];

// Every provider the account can see: itself plus its affiliated doctors
export function providerScope(db, providerId) {
  const rows = q.all(db, 'SELECT id FROM providers WHERE id = ? OR parent_id = ?', providerId, providerId);
  return rows.map((r) => Number(r.id));
}

export function priceRow(db, providerId, serviceId) {
  return q.get(db, `SELECT * FROM price_list_items
                    WHERE provider_id = ? AND service_id = ? AND active = 1`, providerId, serviceId);
}

// The service price at a provider:
// 1) a price on its own list 2) the parent hospital/clinic price 3) the general contract price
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
  provider: 'Provider price list',
  parent: 'Parent hospital price list',
  contract: 'General contract price',
};

// الفئات اللي بيقدمها كل نوع مقدم خدمة: عليها بتتبني قائمة أسعاره
export const CATEGORIES_BY_TYPE = {
  hospital: ['Outpatient clinics', 'Labs', 'Imaging', 'Surgery', 'Drugs', 'Physiotherapy', 'Immunology'],
  clinic: ['Outpatient clinics', 'Labs', 'Imaging', 'Physiotherapy'],
  doctor: ['Outpatient clinics'],
  lab: ['Labs'],
  scan: ['Imaging'],
  pharmacy: ['Drugs'],
};

// الفئات المسموحة لمقدم خدمة: نوعه + تخصصه (مركز أسنان بياخد الأسنان)
export function allowedCategories(provider) {
  const base = [...(CATEGORIES_BY_TYPE[String(provider && provider.type)] || [])];
  const specialty = String((provider && provider.specialty) || '').toLowerCase();
  if (specialty.includes('dent') || specialty.includes('أسنان') || specialty.includes('اسنان')) base.push('Dental');
  return base;
}

// مركز أسنان؟ خدمات الأسنان بتظهر عند مراكز الأسنان بس
export const isDentalProvider = (provider) => {
  const specialty = String((provider && provider.specialty) || '').toLowerCase();
  return specialty.includes('dent') || specialty.includes('أسنان') || specialty.includes('اسنان');
};

// خدمة مسموحة لمقدم الخدمة؟ لازم تكون على برايس ليسته هو نفسه
export function serviceAllowedForProvider(db, provider, service) {
  if (!provider || !service) return false;
  if (String(service.category) === 'Dental' && !isDentalProvider(provider)) return false;
  return Boolean(priceRow(db, provider.id, service.id));
}

// A provider price list: only the services on his own list, at his own price
export function priceListFor(db, providerId) {
  const provider = q.get(db, 'SELECT * FROM providers WHERE id = ?', providerId);
  const services = q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name LIMIT 500');
  // كل أسعار المقدم في استعلام واحد (بدل استعلام لكل خدمة)
  const ownRows = q.all(db, 'SELECT * FROM price_list_items WHERE provider_id = ? AND active = 1', providerId);
  const ownByService = new Map(ownRows.map((row) => [Number(row.service_id), row]));
  return services
    .filter((s) => !(String(s.category) === 'Dental' && !isDentalProvider(provider)))
    .map((s) => {
      const own = ownByService.get(Number(s.id)) || null;
      return {
        service: s,
        price: own ? Number(own.price_piasters) : Number(s.contract_price_piasters),
        source: own ? 'provider' : 'none',
        item: own || null,
        own: Boolean(own),
        diff: (own ? Number(own.price_piasters) : Number(s.contract_price_piasters)) - Number(s.contract_price_piasters),
      };
    });
}

// Price map for forms: { serviceId: { providerId: piasters } }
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

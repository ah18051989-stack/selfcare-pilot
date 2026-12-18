import { q } from '../db/index.js';

// ===== Encounter coverage rules =====
// A follow-up consultation is free within 7 days of the previous encounter:
//  - doctor account: the same doctor for the same member
//  - hospital / clinic account: the same specialty inside the same hospital
// Anything else (a different specialty or a different doctor) is a chargeable encounter,
// even on the same day. The 7 days are counted from the encounter date itself.

export const FOLLOW_UP_DAYS = 7;

export const COVERAGE = {
  chargeable: 'Chargeable',
  free_follow_up: 'Free follow-up',
};

const dayNumber = (iso) => {
  const [y, m, d] = String(iso || '').slice(0, 10).split('-').map(Number);
  if (!y || !m || !d) return null;
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
};

// Days between two ISO dates (b - a), or null when either date is unusable.
export function daysBetween(a, b) {
  const da = dayNumber(a);
  const db = dayNumber(b);
  if (da === null || db === null) return null;
  return db - da;
}

// The earlier encounter this one follows, when the follow-up rule applies.
export function findFollowUpVisit(db, {
  memberId, providerId, providerType, specialtyId, visitDate,
}) {
  if (!memberId || !providerId || !visitDate) return null;
  const from = new Date(`${String(visitDate).slice(0, 10)}T00:00:00Z`);
  from.setUTCDate(from.getUTCDate() - FOLLOW_UP_DAYS);
  const since = from.toISOString().slice(0, 10);

  const rows = q.all(db, `
    SELECT id, visit_no, visit_date, provider_id, specialty_id, doctor_id
    FROM visits
    WHERE member_id = ? AND provider_id = ? AND visit_date >= ? AND visit_date <= ?
    ORDER BY visit_date DESC, id DESC`, memberId, providerId, since, visitDate);

  for (const row of rows) {
    if (providerType === 'doctor') return row; // same doctor for the same member
    if (specialtyId && Number(row.specialty_id) === Number(specialtyId)) return row; // same specialty in the same hospital
  }
  return null;
}

// The decision for a new encounter, ready to store on the visit.
export function resolveCoverage(db, {
  memberId, provider, specialtyId, visitDate,
}) {
  const previous = findFollowUpVisit(db, {
    memberId, providerId: provider.id, providerType: provider.type, specialtyId, visitDate,
  });
  return {
    coverage: previous ? 'free_follow_up' : 'chargeable',
    followUpOfVisitId: previous ? previous.id : null,
    previousVisitNo: previous ? previous.visit_no : null,
    previousVisitDate: previous ? previous.visit_date : null,
  };
}

// Consultation services are the ones the follow-up rule makes free.
export const isConsultationService = (service) => String(service.category || '').trim() === 'Outpatient clinics';

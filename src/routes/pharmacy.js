import { msgFor } from '../i18n/index.js';
import express from 'express';
import { q, tx } from '../db/index.js';
import { requireAuth, setFlash } from '../lib/auth.js';
import { requirePerm, can } from '../lib/perms.js';
import { formatEGP } from '../lib/money.js';
import { id, HttpError } from '../lib/validate.js';
import { searchDrugs, loadDrug, lineShare, computePack, packLabel, DRUG_FORMS, PACK_TYPES, UNIT_LABELS } from '../lib/drugs.js';
import { copayForClaim } from '../lib/claim-inputs.js';
import {
  findMember, activeAuths, recentDrugDispense, recentAuthDispense,
  dispenseDrugs, dispenseItems, loadDispense,
} from '../lib/dispense.js';

const CLAIM_STATUS = {
  received: 'Awaiting pricing',
  calculated: 'Calculated',
  partially_paid: 'Partially paid',
  paid: 'Fully paid',
  rejected: 'Rejected',
};

// تحمّل الأدوية من برنامج المشترك — مفيش تحمّل على المشترك نفسه
const copayOf = (db, member) => (member ? copayForClaim(db, member.id, 'Drugs') : 0);

export default function pharmacyRoutes(db) {
  const r = express.Router();
  r.use(requireAuth);

  const isPharmacist = (user) => (user.role === 'provider' || (user.role === 'admin' && user.acting_as))
    && q.get(db, 'SELECT type FROM providers WHERE id = ?', user.provider_id)?.type === 'pharmacy';

  const requirePharmacist = (req) => {
    if (!isPharmacist(req.user)) throw new HttpError(403, 'Dispensing is available to pharmacy accounts only.');
  };

  // ===== Drug catalog (available to every account) =====
  r.get('/drugs', requirePerm('catalog', 'view'), (req, res) => {
    // كتالوج الأدوية عند الشبكة الطبية بس
    if (!(req.user.role === 'admin' || (req.user.role !== 'provider' && req.user.role !== 'member' && can(req.user, 'network')))) throw new HttpError(403, 'The drug catalog belongs to the medical network portal.');
    const term = String(req.query.q || '').trim();
    const rows = searchDrugs(db, term).map((d) => {
      const { unitShare } = lineShare(d, 1, 0); // كتالوج عام: مفيش مشترك، فمفيش تحمّل
      return { ...d, unitShare, packLabel: packLabel(d) };
    });
    res.render('pharmacy/drugs', {
      title: 'Drug catalog', rows, term, DRUG_FORMS,
      canSeeCost: ['provider', 'approvals', 'claims', 'admin'].includes(req.user.role),
    });
  });

  // ===== Dispense log =====
  r.get('/dispense', requirePerm('pharmacy', 'view'), (req, res) => {
    const user = req.user;
    const filters = [];
    const params = [];
    if (isPharmacist(user)) { filters.push('d.pharmacy_id = ?'); params.push(user.provider_id); }
    else if (!['claims', 'admin', 'approvals'].includes(user.role)) {
      throw new HttpError(403, 'The dispense log is available to the pharmacy, Claims and administration.');
    }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    const rows = q.all(db, `
      SELECT d.*, m.full_name AS member_name, m.employee_no, p.name AS pharmacy_name,
             c.claim_no, pa.auth_no,
             (SELECT COUNT(*) FROM dispense_items di WHERE di.dispense_id = d.id) AS items_count
      FROM dispenses d
      JOIN users m ON m.id = d.member_id
      JOIN providers p ON p.id = d.pharmacy_id
      LEFT JOIN claims c ON c.id = d.claim_id
      LEFT JOIN pre_authorizations pa ON pa.id = d.pre_auth_id
      ${where}
      ORDER BY d.created_at DESC, d.id DESC LIMIT 200`, ...params);
    const totals = q.get(db, `SELECT COUNT(*) AS total,
        COALESCE(SUM(d.patient_share_piasters), 0) AS share,
        COALESCE(SUM(d.net_payable_piasters), 0) AS net
      FROM dispenses d ${where}`, ...params);
    res.render('pharmacy/dispenses', {
      title: 'Dispensing', rows, totals: totals || {}, CLAIM_STATUS,
      canDispense: isPharmacist(user),
    });
  });

  // ===== Dispense screen =====
  r.get('/dispense/new', requirePerm('pharmacy', 'create'), (req, res) => {
    requirePharmacist(req);
    const code = String(req.query.member || '').trim();
    const term = String(req.query.q || '').trim();
    const member = code ? findMember(db, code) : null;
    const auths = member ? activeAuths(db, member.id) : [];
    const memberCopayBps = copayOf(db, member);
    const drugs = searchDrugs(db, term).map((d) => ({ ...d, unitShare: lineShare(d, 1, memberCopayBps).unitShare, copayBps: memberCopayBps, packLabel: packLabel(d), pack: computePack(d, { dosePerIntake: 1, timesPerDay: 1, days: 1 }) }));
    const recent = member
      ? q.all(db, `SELECT d.id, d.dispense_no, d.created_at, d.patient_share_piasters, p.name AS pharmacy_name,
                          GROUP_CONCAT(dr.trade_name, ', ' ORDER BY dr.trade_name) AS drugs
                   FROM dispenses d
                   JOIN providers p ON p.id = d.pharmacy_id
                   LEFT JOIN dispense_items di ON di.dispense_id = d.id
                   LEFT JOIN drugs dr ON dr.id = di.drug_id
                   WHERE d.member_id = ?
                   GROUP BY d.id, d.dispense_no, d.created_at, d.patient_share_piasters, p.name ORDER BY d.created_at DESC LIMIT 5`, member.id)
      : [];
    res.render('pharmacy/new', {
      title: 'Dispense drugs', code, term, member, auths, drugs, recent,
      DRUG_FORMS, PACK_TYPES, UNIT_LABELS,
      error: null, form: {},
    });
  });

  r.post('/dispense', requirePerm('pharmacy', 'create'), (req, res) => {
    requirePharmacist(req);
    const back = (error, status = 400) => {
      const code = String(req.body.member_code || '').trim();
      const member = code ? findMember(db, code) : null;
      return res.status(status).render('pharmacy/new', {
        title: 'Dispense drugs', code, term: '', member,
        auths: member ? activeAuths(db, member.id) : [],
        drugs: searchDrugs(db, '').map((d) => ({ ...d, unitShare: lineShare(d, 1).unitShare, packLabel: packLabel(d), pack: computePack(d, { dosePerIntake: 1, timesPerDay: 1, days: 1 }) })),
        recent: member ? q.all(db, `SELECT d.id, d.dispense_no, d.created_at, d.patient_share_piasters, p.name AS pharmacy_name,
                          GROUP_CONCAT(dr.trade_name, ', ' ORDER BY dr.trade_name) AS drugs
                   FROM dispenses d JOIN providers p ON p.id = d.pharmacy_id
                   LEFT JOIN dispense_items di ON di.dispense_id = d.id
                   LEFT JOIN drugs dr ON dr.id = di.drug_id
                   WHERE d.member_id = ? GROUP BY d.id, d.dispense_no, d.created_at, d.patient_share_piasters, p.name ORDER BY d.created_at DESC LIMIT 5`, member.id) : [],
        DRUG_FORMS, PACK_TYPES, UNIT_LABELS,
        error, form: req.body,
      });
    };

    const member = findMember(db, req.body.member_code);
    if (!member) {
      return back('Member code not found or not active. Check the employee number (for example EMP-1001) or the member email and try again.', 400);
    }

    const raw = req.body.drug_ids;
    const drugIds = [...new Set((Array.isArray(raw) ? raw : [raw])
      .flatMap((v) => String(v == null ? '' : v).split(','))
      .map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (!drugIds.length) return back('Select at least one drug.');

    const lines = [];
    for (const drugId of drugIds) {
      const drug = loadDrug(db, drugId);
      if (!drug) return back('A selected drug is not available.');
      const dosePerIntake = Number(req.body[`dose_${drugId}`]) || 1;
      const timesPerDay = Number(req.body[`times_${drugId}`]) || 1;
      const days = Number(req.body[`days_${drugId}`]) || 1;
      if (dosePerIntake <= 0 || timesPerDay <= 0 || days <= 0) {
        return back('Dose, times per day and days must all be greater than zero.');
      }
      lines.push({ drug, dosePerIntake, timesPerDay, days });
    }

    const preAuthId = req.body.pre_auth_id ? id(req.body.pre_auth_id, { field: 'pre-approval' }) : null;
    let note = String(req.body.note || '').trim().slice(0, 300) || null;
    // مفيش صرف من غير سند: موافقة مسبقة، أو رقم روشتة مكتوب
    if (!preAuthId) {
      const prescription = String(req.body.prescription_no || '').trim().slice(0, 60);
      if (!prescription) {
        return back(msgFor(req)('A dispense needs either an active pre-approval or a prescription number.'), 409);
      }
      note = `روشتة ${prescription}${note ? ' — ' + note : ''}`;
    }

    // Recent dispense warning for the same drug (allowed after confirmation)
    const warnings = [];
    for (const { drug } of lines) {
      const recentSame = recentDrugDispense(db, member.id, drug.id, 7);
      if (recentSame) warnings.push(`${drug.trade_name} was dispensed before on ${recentSame.dispense_no} (${String(recentSame.created_at).slice(0, 10)}).`);
    }
    if (warnings.length && req.body.confirm_recent !== '1') {
      return back(`Warning: ${warnings.join(' ')} If you are sure the dispense is correct, tick "Confirm dispense" and try again.`, 409);
    }

    let result;
    try {
      result = tx(db, () => dispenseDrugs(db, {
        member, pharmacyId: req.user.provider_id, pharmacistId: req.user.id, lines, preAuthId, note,
      }));
    } catch (err) {
      return back(err.message || 'The dispense could not be recorded.', err.status || 400);
    }

    setFlash(db, req, msgFor(req)('Dispensed {no}, member share {share}, claim {claim}.', { no: result.dispenseNo, share: formatEGP(result.totalShare), claim: result.claimNo }));
    res.redirect(303, `/dispense/${result.id}`);
  });

  // ===== Dispense receipt =====
  r.get('/dispense/:id', requirePerm('pharmacy', 'view'), (req, res) => {
    const did = id(req.params.id, { field: 'dispense' });
    const row = loadDispense(db, did);
    if (!row) throw new HttpError(404, 'Dispense not found.');
    const user = req.user;
    if (user.role === 'member' && Number(row.member_id) !== Number(user.id)) throw new HttpError(404, 'Dispense not found.');
    if (isPharmacist(user) && Number(row.pharmacy_id) !== Number(user.provider_id)) throw new HttpError(404, 'Dispense not found.');
    const items = dispenseItems(db, did);
    res.render('pharmacy/detail', {
      title: row.dispense_no, row, items, CLAIM_STATUS,
      canOpenClaim: ['claims', 'admin', 'provider'].includes(user.role),
    });
  });

  // ===== Member dispenses =====
  r.get('/member/dispenses', requirePerm('pharmacy', 'view'), (req, res) => {
    if (req.user.role !== 'member') throw new HttpError(403, 'This page is for members.');
    const rows = q.all(db, `
      SELECT d.*, p.name AS pharmacy_name, c.claim_no, pa.auth_no,
             GROUP_CONCAT(dr.trade_name || ' ×' || CAST(di.quantity AS TEXT), ', ' ORDER BY dr.trade_name) AS drugs
      FROM dispenses d
      JOIN providers p ON p.id = d.pharmacy_id
      LEFT JOIN claims c ON c.id = d.claim_id
      LEFT JOIN pre_authorizations pa ON pa.id = d.pre_auth_id
      LEFT JOIN dispense_items di ON di.dispense_id = d.id
      LEFT JOIN drugs dr ON dr.id = di.drug_id
      WHERE d.member_id = ?
      GROUP BY d.id, p.name, c.claim_no, pa.auth_no ORDER BY d.created_at DESC, d.id DESC`, req.user.id);
    const totals = q.get(db, `SELECT COUNT(*) AS total,
        COALESCE(SUM(patient_share_piasters), 0) AS share,
        COALESCE(SUM(total_public_piasters), 0) AS public_total
      FROM dispenses WHERE member_id = ?`, req.user.id);
    res.render('member/dispenses', { title: 'My dispenses', rows, totals: totals || {}, CLAIM_STATUS });
  });

  return r;
}

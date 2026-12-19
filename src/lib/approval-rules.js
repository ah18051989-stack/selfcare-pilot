// ===== قواعد الموافقة على الخدمة =====
// كل خدمة في الكتالوج ليها قرار افتراضي: موافقة تلقائية، رفض تلقائي، أو مراجعة.
// وفيه مستويين أعلى: ربط الخدمة بتشخيصات معيّنة، وقاعدة التكرار (أول مرة تلقائي، وبعدها حسب المدة من آخر مرة).
import { q } from '../db/index.js';

export const APPROVAL_MODES = ['auto_approve', 'auto_reject', 'review'];

export const APPROVAL_LABEL_KEY = {
  auto_approve: 'approval_mode.auto_approve',
  auto_reject: 'approval_mode.auto_reject',
  review: 'approval_mode.review',
};

export const DECISION_LABEL_KEY = {
  auto_approve: 'decision.auto_approved',
  auto_reject: 'decision.auto_rejected',
  review: 'decision.sent_for_review',
};

export const REPEAT_RULES = ['off', 'escalate'];

const DAY = 24 * 60 * 60 * 1000;

// حدود قاعدة التكرار: أقل من شهر رفض، أقل من شهرين مراجعة، أقل من 3 شهور موافقة تلقائية، وبعد كده زي أول مرة.
export const REPEAT_THRESHOLDS_DAYS = { reject: 30, review: 60, approve: 90 };

// التشخيصات المربوطة بالخدمة
export function diagnosesForService(db, serviceId) {
  return q.all(db, 'SELECT * FROM service_diagnoses WHERE service_id = ? ORDER BY code', serviceId);
}

// آخر مرة اتعملت الخدمة للمشترك (أي طلب مش مرفوض)
export function lastUseOfService(db, memberId, serviceId) {
  const row = q.get(db, `SELECT MAX(created_at) AS last_at FROM approval_requests
    WHERE member_id = ? AND service_id = ? AND status <> 'rejected'`, memberId, serviceId);
  return row && row.last_at ? row.last_at : null;
}

const daysBetween = (fromIso, nowIso) => Math.floor((new Date(nowIso).getTime() - new Date(fromIso).getTime()) / DAY);

// ===== القرار =====
// بيرجع { decision, reason, matched } — matched = التشخيص اللي طابق الربط (لو فيه ربط).
export function decideServiceApproval(db, { service, memberId, diagnosisCodes = [], now = new Date().toISOString() }) {
  const codes = (diagnosisCodes || []).filter(Boolean).map((c) => String(c).toUpperCase());

  // 1) ربط التشخيصات: لو الخدمة مربوطة بتشخيصات وولا واحد منها في تشخيصات الكشف، الخدمة بتروح للمراجعة (مش رفض)
  const bindings = diagnosesForService(db, service.id);
  if (bindings.length) {
    const match = bindings.find((b) => codes.includes(String(b.code).toUpperCase()));
    if (!match) {
      return {
        decision: 'review',
        matched: null,
        reasonKey: 'reason.diagnosis_mismatch',
        reasonArgs: { codes: bindings.map((b) => b.code).join(', ') },
        reason: `The service is tied to diagnosis ${bindings.map((b) => b.code).join(', ')} and the encounter diagnosis is different — so it needs a review.`,
      };
    }
    if (match.mode === 'review') {
      return {
        decision: 'review',
        matched: match,
        reasonKey: 'reason.diagnosis_review',
        reasonArgs: { code: match.code },
        reason: `Diagnosis ${match.code} needs a review before this service.`,
      };
    }
    // match.mode === 'allow' → نكمل بالقواعد التانية
  }

  // 2) قاعدة التكرار
  if (service.repeat_rule === 'escalate') {
    const last = lastUseOfService(db, memberId, service.id);
    if (last) {
      const days = daysBetween(last, now);
      if (days < REPEAT_THRESHOLDS_DAYS.reject) {
        return {
          decision: 'auto_reject',
          reasonKey: 'reason.repeat_reject',
          reasonArgs: { days },
          reason: `The same service was used ${days} day(s) ago — under a month, so it is refused.`,
        };
      }
      if (days < REPEAT_THRESHOLDS_DAYS.review) {
        return {
          decision: 'review',
          reasonKey: 'reason.repeat_review',
          reasonArgs: { days },
          reason: `The same service was used ${days} day(s) ago — within two months, so it needs a review.`,
        };
      }
      if (days < REPEAT_THRESHOLDS_DAYS.approve) {
        return {
          decision: 'auto_approve',
          reasonKey: 'reason.repeat_approve',
          reasonArgs: { days },
          reason: `The same service was used ${days} day(s) ago — within three months, so it is approved automatically.`,
        };
      }
    }
  }

  // 3) القرار الافتراضي على الخدمة
  const mode = APPROVAL_MODES.includes(service.approval_mode) ? service.approval_mode : 'auto_approve';
  return {
    decision: mode,
    reasonKey: mode === 'auto_approve' ? 'reason.mode_auto_approve'
      : mode === 'auto_reject' ? 'reason.mode_auto_reject' : 'reason.mode_review',
    reasonArgs: {},
    reason: mode === 'auto_approve' ? 'The service is set to automatic approval.'
      : mode === 'auto_reject' ? 'The service is set to automatic rejection.'
        : 'The service is set to review.',
  };
}

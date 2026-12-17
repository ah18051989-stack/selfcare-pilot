// مساعد الشبكة: بيدقّق القاموس الطبي (توحيد الاسم والكود) وبيقارن الأسعار بين مقدمي
// الخدمة، وبي نبّه على الخدمات اللي مالهاش سعر خاص عند مقدم (بتتحسب بسعر التعاقد).
// بيقترح ويوضح المصادر بس — أي تعديل على الأسعار أو القاموس بإيد البني آدم.
import { q } from '../db/index.js';
import { formatEGP, formatPct } from './money.js';
import { effectivePrice, PRICE_SOURCE_LABEL, PROVIDER_TYPES } from './pricing.js';

// بادئة الكود المفروض تطابق التصنيف
const CODE_CATEGORY = {
  CONSULT: 'عيادات خارجية',
  LAB: 'تحاليل',
  RAD: 'أشعة',
  SURG: 'عمليات',
  DRUG: 'أدوية',
  PHYSIO: 'علاج طبيعي',
};

const AR_DIACRITICS = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g;

// توحيد الاسم للمقارنة: نشيل التشكيل والتطويل والعلامات والأقواس وأل التعريف والمسافات الزيادة
export function normalizeName(raw) {
  return String(raw || '')
    .replace(AR_DIACRITICS, '')
    .replace(/\u0640/g, '')
    .replace(/[()\[\]{}«»"'،,.:;!?\-–—_/\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^ال/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const codePrefix = (code) => String(code || '').split('-')[0].toUpperCase();

// ===== تدقيق القاموس الطبي =====
export function dictionaryBrief(db) {
  const services = q.all(db, 'SELECT * FROM services ORDER BY category, name');
  const priceRows = q.all(db, 'SELECT provider_id, service_id, price_piasters FROM price_list_items WHERE active = 1');
  const priceCount = new Map();
  for (const row of priceRows) priceCount.set(row.service_id, (priceCount.get(row.service_id) || 0) + 1);

  const issues = [];
  const byNormalized = new Map();
  for (const s of services) {
    const key = normalizeName(s.name);
    byNormalized.set(key, [...(byNormalized.get(key) || []), s]);

    const prefix = codePrefix(s.code);
    const expected = CODE_CATEGORY[prefix];
    if (expected && s.category !== expected) {
      issues.push({
        service: s,
        type: 'code_mismatch',
        tone: 'warn',
        message: `كود الخدمة «${s.code}» بيبدأ بـ ${prefix} (المفروض ${expected}) لكن التصنيف المسجل «${s.category}» — الكود مش مطابق للتصنيف.`,
        source: 'كتالوج الخدمات',
      });
    }
    if (!s.unit) {
      issues.push({
        service: s, type: 'missing_unit', tone: 'info',
        message: `الخدمة «${s.name}» من غير وحدة قياس (زي: زيارة، تحليل، فحص).`,
        source: 'كتالوج الخدمات',
      });
    }
    if (!s.description) {
      issues.push({
        service: s, type: 'missing_description', tone: 'info',
        message: `الخدمة «${s.name}» من غير وصف — الوصف بيساعد الموافقات والمساعد يشرح الخدمة.`,
        source: 'كتالوج الخدمات',
      });
    }
    if (!priceCount.get(s.id)) {
      issues.push({
        service: s, type: 'no_provider_price', tone: 'info',
        message: `الخدمة «${s.name}» مالهاش سعر خاص عند أي مقدم خدمة — بتتحسب بسعر التعاقد ${formatEGP(s.contract_price_piasters)}.`,
        source: 'قوائم الأسعار',
      });
    }
  }

  // أسماء متكررة بصيغ مختلفة
  for (const [, group] of byNormalized) {
    if (group.length < 2) continue;
    const codes = group.map((g) => g.code).join('، ');
    for (const s of group) {
      issues.push({
        service: s,
        type: 'duplicate_name',
        tone: 'warn',
        message: `اسم الخدمة «${s.name}» متكرر بصيغة تانية في الكتالوج (أكواد: ${codes}) — يحتاج توحيد في اسم واحد وكود واحد.`,
        source: 'كتالوج الخدمات',
      });
    }
  }

  const counts = {
    services: services.length,
    issues: issues.length,
    codeMismatch: issues.filter((i) => i.type === 'code_mismatch').length,
    duplicates: issues.filter((i) => i.type === 'duplicate_name').length,
    missingUnit: issues.filter((i) => i.type === 'missing_unit').length,
    missingDescription: issues.filter((i) => i.type === 'missing_description').length,
    noProviderPrice: issues.filter((i) => i.type === 'no_provider_price').length,
  };

  const headline = counts.issues
    ? `القاموس فيه ${counts.issues} ملاحظة: ${counts.codeMismatch} كود مش مطابق للتصنيف، ${counts.duplicates} اسم مكرر، ${counts.noProviderPrice} خدمة من غير سعر خاص عند أي مقدم.`
    : 'القاموس الطبي سليم: كل الأكواد مطابقة لتصنيفاتها ومفيش أسماء مكررة.';

  return {
    services, issues, counts,
    advice: {
      tone: counts.codeMismatch || counts.duplicates ? 'warn' : counts.issues ? 'info' : 'ok',
      label: counts.issues ? 'محتاج مراجعة' : 'سليم',
      headline,
      nextStep: 'التعديل على الكتالوج من شاشة خدمات الكتالوج (المسؤول) — المساعد بيدقّق ويقول المصدر بس.',
    },
  };
}

// ===== مقارنة سعر خدمة بين مقدمي الخدمة =====
export function serviceComparison(db, serviceId) {
  const service = q.get(db, 'SELECT * FROM services WHERE id = ?', serviceId);
  if (!service) return null;
  const providers = q.all(db, 'SELECT * FROM providers WHERE active = 1 ORDER BY name');
  const rows = providers.map((p) => {
    const eff = effectivePrice(db, p.id, service.id, service.contract_price_piasters);
    return {
      provider: p,
      typeLabel: PROVIDER_TYPES[p.type] || p.type,
      price: Number(eff.price),
      source: eff.source,
      sourceLabel: PRICE_SOURCE_LABEL[eff.source],
      hasOwnPrice: eff.source === 'provider',
      diffFromContract: Number(eff.price) - Number(service.contract_price_piasters),
    };
  });
  const priced = rows.filter((r) => r.hasOwnPrice).sort((a, b) => a.price - b.price);
  const all = [...rows].sort((a, b) => a.price - b.price);
  const min = all.length ? all[0] : null;
  const max = all.length ? all[all.length - 1] : null;
  const spread = min && max ? max.price - min.price : 0;
  const spreadPct = min && min.price > 0 ? Math.round((spread / min.price) * 10000) / 100 : 0;
  const avg = all.length ? Math.round(all.reduce((s, r) => s + r.price, 0) / all.length) : 0;

  const reasons = [];
  reasons.push({
    text: `سعر التعاقد العام للخدمة ${formatEGP(service.contract_price_piasters)}.`,
    source: 'كتالوج الخدمات',
    tone: 'info',
  });
  if (min) {
    reasons.push({
      text: min.price === max.price
        ? `كل مقدمي الخدمة بنفس السعر (${formatEGP(min.price)}).`
        : `أقل سعر ${formatEGP(min.price)} عند ${min.provider.name}، وأعلى سعر ${formatEGP(max.price)} عند ${max.provider.name}، والفرق ${formatEGP(spread)} (${spreadPct}% من الأقل).`,
      source: 'قوائم أسعار مقدمي الخدمة',
      tone: 'ok',
    });
    reasons.push({
      text: `متوسط الأسعار في الشبكة ${formatEGP(avg)}، و${priced.length} من ${all.length} مقدم ليهم سعر خاص للخدمة دي.`,
      source: 'قوائم أسعار مقدمي الخدمة',
      tone: 'info',
    });
    const aboveContract = all.filter((r) => r.diffFromContract > 0);
    if (aboveContract.length) {
      reasons.push({
        text: `${aboveContract.length} مقدم سعره أعلى من سعر التعاقد: ${aboveContract.slice(0, 4).map((r) => `${r.provider.name} (${formatEGP(r.diffFromContract)} زيادة)`).join('، ')}.`,
        source: 'قوائم أسعار مقدمي الخدمة',
        tone: 'warn',
      });
    }
  }
  const unpriced = rows.filter((r) => !r.hasOwnPrice);
  if (unpriced.length) {
    reasons.push({
      text: `${unpriced.length} مقدم من غير سعر خاص للخدمة (بيتحسب بسعر التعاقد أو سعر المستشفى التابع لها): ${unpriced.slice(0, 4).map((r) => r.provider.name).join('، ')}${unpriced.length > 4 ? ' وغيرهم' : ''}.`,
      source: 'قوائم أسعار مقدمي الخدمة',
      tone: 'info',
    });
  }

  return {
    service,
    rows,
    sorted: all,
    min,
    max,
    spread,
    spreadPct,
    avg,
    reasons,
    advice: {
      tone: spread > 0 ? 'info' : 'ok',
      label: 'مقارنة أسعار',
      headline: min && spread > 0
        ? `الخدمة «${service.name}» بتختلف ${formatEGP(spread)} بين ${min.provider.name} (${formatEGP(min.price)}) و${max.provider.name} (${formatEGP(max.price)}).`
        : `كل مقدمي الخدمة بنفس السعر للخدمة «${service.name}»${min ? ` (${formatEGP(min.price)})` : ''}.`,
      nextStep: 'تعديل الأسعار من شاشة قوائم الأسعار — المساعد بيقارن ويقول المصدر بس.',
    },
  };
}

// مكان مقدم خدمة معين من المدى
export function providerPosition(brief, providerId) {
  if (!brief || !brief.sorted.length) return null;
  const row = brief.sorted.find((r) => Number(r.provider.id) === Number(providerId));
  if (!row) return null;
  const cheaper = brief.sorted.filter((r) => r.price < row.price).length;
  const dearer = brief.sorted.filter((r) => r.price > row.price).length;
  return {
    row,
    cheaper,
    dearer,
    of: brief.sorted.length,
    text: cheaper === 0
      ? `أرخص سعر في الشبكة للخدمة دي (${formatEGP(row.price)}).`
      : dearer === 0
        ? `أعلى سعر في الشبكة للخدمة دي (${formatEGP(row.price)}) — فيه ${cheaper} مقدم أرخص.`
        : `في الوسط: ${cheaper} مقدم أرخص منه و${dearer} أغلى، بسعر ${formatEGP(row.price)}.`,
  };
}

// ===== ملخص الشبكة لمقدم خدمة: مقارنة أسعاره + الخدمات اللي من غير سعر عنده =====
export function providerNetworkBrief(db, providerId) {
  const provider = q.get(db, 'SELECT * FROM providers WHERE id = ?', providerId);
  if (!provider) return null;
  const services = q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name');
  const comparisons = [];
  const gaps = [];
  for (const s of services) {
    const brief = serviceComparison(db, s.id);
    if (!brief) continue;
    const position = providerPosition(brief, providerId);
    if (!position) continue;
    if (!position.row.hasOwnPrice) {
      gaps.push({
        service: s,
        position,
        effective: position.row.price,
        sourceLabel: position.row.sourceLabel,
        min: brief.min,
        max: brief.max,
        spread: brief.spread,
      });
      continue;
    }
    comparisons.push({ service: s, position, brief });
  }

  const gapsWithSaving = gaps.filter((g) => g.position.cheaper > 0);
  const reasons = [];
  reasons.push({
    text: comparisons.length
      ? `عند ${provider.name} ${comparisons.length} خدمة بسعر خاص — من دول ${comparisons.filter((c) => c.position.cheaper === 0).length} أرخص سعر في الشبكة.`
      : `مفيش خدمات بسعر خاص عند ${provider.name} — كله بيتحسب بسعر التعاقد.`,
    source: 'قوائم أسعار مقدمي الخدمة',
    tone: 'info',
  });
  if (gaps.length) {
    reasons.push({
      text: `${gaps.length} خدمة في الكتالوج من غير سعر خاص عند ${provider.name} (بتتحسب ${gaps[0].sourceLabel})${gapsWithSaving.length ? `، ومنها ${gapsWithSaving.length} فيه مقدم تاني أرخص منه` : ''}.`,
      source: 'قوائم أسعار مقدمي الخدمة',
      tone: gapsWithSaving.length ? 'warn' : 'info',
    });
  }
  const dearer = comparisons.filter((c) => c.position.dearer === 0 && c.position.cheaper > 0);
  if (dearer.length) {
    reasons.push({
      text: `${dearer.length} خدمة سعر ${provider.name} فيها أعلى سعر في الشبكة: ${dearer.slice(0, 3).map((c) => `${c.service.name} (${formatEGP(c.position.row.price)})`).join('، ')}.`,
      source: 'قوائم أسعار مقدمي الخدمة',
      tone: 'warn',
    });
  }

  return {
    provider,
    comparisons,
    gaps,
    gapsWithSaving,
    reasons,
    advice: {
      tone: dearer.length || gapsWithSaving.length ? 'warn' : 'ok',
      label: 'مراجعة أسعار',
      headline: comparisons.length || gaps.length
        ? `${provider.name}: ${comparisons.length} خدمة بسعر خاص، و${gaps.length} خدمة بسعر التعاقد — ${dearer.length} خدمة بسعر أعلى من الشبكة.`
        : `مفيش بيانات أسعار كفاية لمقدم الخدمة ده.`,
      nextStep: 'راجع الخدمات المعلّمة واضبط السعر من فورم قائمة الأسعار تحت — المساعد بيقارن بس.',
    },
  };
}

// ===== نصوص المحادثة =====
export function dictionaryText(brief) {
  if (!brief) return 'مش لاقي الكتالوج.';
  const lines = [brief.advice.headline];
  if (brief.issues.length) {
    lines.push('الملاحظات:');
    brief.issues.slice(0, 12).forEach((i, n) => lines.push(`${n + 1}) ${i.message} [المصدر: ${i.source}]`));
    if (brief.issues.length > 12) lines.push(`و${brief.issues.length - 12} ملاحظة كمان.`);
  }
  lines.push(brief.advice.nextStep);
  return lines.join('\n');
}

export function comparisonText(brief, providerId = null) {
  if (!brief) return 'مش لاقي الخدمة دي في الكتالوج.';
  const lines = [brief.advice.headline];
  brief.reasons.forEach((r, i) => lines.push(`${i + 1}) ${r.text} [المصدر: ${r.source}]`));
  if (providerId) {
    const pos = providerPosition(brief, providerId);
    if (pos) lines.push(`مكان مقدم الخدمة المختار: ${pos.text} [المصدر: قوائم أسعار مقدمي الخدمة]`);
  }
  lines.push(brief.advice.nextStep);
  return lines.join('\n');
}

export function providerNetworkText(brief) {
  if (!brief) return 'مش لاقي مقدم الخدمة ده.';
  const lines = [brief.advice.headline];
  brief.reasons.forEach((r, i) => lines.push(`${i + 1}) ${r.text} [المصدر: ${r.source}]`));
  if (brief.gapsWithSaving.length) {
    lines.push('خدمات من غير سعر خاص وفيه أرخص منها في الشبكة:');
    brief.gapsWithSaving.slice(0, 6).forEach((g, i) => lines.push(`${i + 1}) ${g.service.name} — ${g.position.text}`));
  }
  lines.push(brief.advice.nextStep);
  return lines.join('\n');
}

// Network assistant: audits the service dictionary (name and code consistency) and compares prices across
// providers, and flags services with no provider-specific price (billed at the contract price).
// It only suggests and shows sources — any change to prices or the dictionary is the human\'s.
import { q } from '../db/index.js';
import { allowedCategories } from './pricing.js';
import { formatEGP } from './money.js';
import { effectivePrice, PRICE_SOURCE_LABEL, PROVIDER_TYPES } from './pricing.js';

// The code prefix that should match the category
const CODE_CATEGORY = {
  CONSULT: 'Outpatient clinics',
  OBGYN: 'Outpatient clinics',
  LAB: 'Labs',
  RAD: 'Imaging',
  SURG: 'Surgery',
  DRUG: 'Drugs',
  PHYSIO: 'Physiotherapy',
  IMMUNO: 'Immunology',
  DENT: 'Dental',
};

const AR_DIACRITICS = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g;

// Normalise the name for comparison: strip diacritics, elongation, punctuation, brackets, the definite article and extra spaces
export function normalizeName(raw) {
  return String(raw || '')
    .replace(AR_DIACRITICS, '')
    .replace(/\u0640/g, '')
    .replace(/[()\[\]{}«»"'.,:;!?\-–—_/\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^ال/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const codePrefix = (code) => String(code || '').split('-')[0].toUpperCase();

// ===== Service dictionary audit =====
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
        message: `Service code "${s.code}" starts with ${prefix} (expected ${expected}) but the recorded category is "${s.category}" — the code does not match the category.`,
        source: 'Service catalog',
      });
    }
    if (!s.unit) {
      issues.push({
        service: s, type: 'missing_unit', tone: 'info',
        message: `Service "${s.name}" has no unit (such as: visit, test, scan).`,
        source: 'Service catalog',
      });
    }
    if (!s.description) {
      issues.push({
        service: s, type: 'missing_description', tone: 'info',
        message: `Service "${s.name}" has no description — a description helps Approvals and the assistant explain the service.`,
        source: 'Service catalog',
      });
    }
    if (!priceCount.get(s.id)) {
      issues.push({
        service: s, type: 'no_provider_price', tone: 'info',
        message: `Service "${s.name}" has no own price at any provider — it is billed at the contract price ${formatEGP(s.contract_price_piasters)}.`,
        source: 'Price lists',
      });
    }
  }

  // Names repeated in different forms
  for (const [, group] of byNormalized) {
    if (group.length < 2) continue;
    const codes = group.map((g) => g.code).join(', ');
    for (const s of group) {
      issues.push({
        service: s,
        type: 'duplicate_name',
        tone: 'warn',
        message: `Service name "${s.name}" is repeated in another form in the catalog (codes: ${codes}) — it needs consolidating into one name and one code.`,
        source: 'Service catalog',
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
    ? `The dictionary has ${counts.issues} finding(s): ${counts.codeMismatch} code(s) not matching the category, ${counts.duplicates} duplicate name(s), ${counts.noProviderPrice} service(s) with no own price at any provider.`
    : 'The service dictionary is clean: every code matches its category and there are no duplicate names.';

  return {
    services, issues, counts,
    advice: {
      tone: counts.codeMismatch || counts.duplicates ? 'warn' : counts.issues ? 'info' : 'ok',
      label: counts.issues ? 'Needs review' : 'Clean',
      headline,
      nextStep: 'Catalog changes are made on the service catalog screen (administrator) — the assistant only audits and names its sources.',
    },
  };
}

// ===== Service price comparison across providers =====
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
    text: `The general contract price for the service is ${formatEGP(service.contract_price_piasters)}.`,
    source: 'Service catalog',
    tone: 'info',
  });
  if (min) {
    reasons.push({
      text: min.price === max.price
        ? `Every provider is at the same price (${formatEGP(min.price)}).`
        : `Lowest price ${formatEGP(min.price)} at ${min.provider.name}, highest price ${formatEGP(max.price)} at ${max.provider.name}, a gap of ${formatEGP(spread)} (${spreadPct}% of the lowest).`,
      source: 'Provider price lists',
      tone: 'ok',
    });
    reasons.push({
      text: `The network average is ${formatEGP(avg)}, and ${priced.length} of ${all.length} providers have their own price for this service.`,
      source: 'Provider price lists',
      tone: 'info',
    });
    const aboveContract = all.filter((r) => r.diffFromContract > 0);
    if (aboveContract.length) {
      reasons.push({
        text: `${aboveContract.length} provider(s) price above the contract price: ${aboveContract.slice(0, 4).map((r) => `${r.provider.name} (${formatEGP(r.diffFromContract)} above)`).join(', ')}.`,
        source: 'Provider price lists',
        tone: 'warn',
      });
    }
  }
  const unpriced = rows.filter((r) => !r.hasOwnPrice);
  if (unpriced.length) {
    reasons.push({
      text: `${unpriced.length} provider(s) have no own price for the service (billed at the contract price or the parent hospital price): ${unpriced.slice(0, 4).map((r) => r.provider.name).join(', ')}${unpriced.length > 4 ? ' and others' : ''}.`,
      source: 'Provider price lists',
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
      label: 'Price comparison',
      headline: min && spread > 0
        ? `Service "${service.name}" varies by ${formatEGP(spread)} between ${min.provider.name} (${formatEGP(min.price)}) and ${max.provider.name} (${formatEGP(max.price)}).`
        : `Every provider is at the same price for "${service.name}"${min ? ` (${formatEGP(min.price)})` : ''}.`,
      nextStep: 'Prices are changed on the price lists screen — the assistant only compares and names its sources.',
    },
  };
}

// Where a given provider sits in the range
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
      ? `Lowest price in the network for this service (${formatEGP(row.price)}).`
      : dearer === 0
        ? `Highest price in the network for this service (${formatEGP(row.price)}) — ${cheaper} provider(s) are cheaper.`
        : `Mid-range: ${cheaper} provider(s) cheaper and ${dearer} more expensive, at ${formatEGP(row.price)}.`,
  };
}

// ===== Provider network summary: its prices compared, and services with no own price =====
export function providerNetworkBrief(db, providerId) {
  const provider = q.get(db, 'SELECT * FROM providers WHERE id = ?', providerId);
  if (!provider) return null;
  const services = q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name');
  // الخدمات اللي مش من فئات المقدم (زي الأسنان عند مستشفى) مش فجوة سعر — هو مش بيقدمها أصلاً
  const categories = allowedCategories(provider);
  const comparisons = [];
  const gaps = [];
  for (const s of services) {
    if (!categories.includes(String(s.category))) continue;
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
  const lowest = comparisons.filter((c) => c.position.cheaper === 0).length;
  reasons.push({
    text: comparisons.length
      ? `${provider.name} has ${comparisons.length} service(s) at its own price — ${lowest} of them at the lowest price in the network.`
      : `${provider.name} has no own prices — everything is billed at the contract price.`,
    key: comparisons.length ? 'advice.own_prices' : 'advice.no_own_prices',
    params: { provider: provider.name, n: comparisons.length, lowest },
    source: 'Provider price lists',
    tone: 'info',
  });
  if (gaps.length) {
    reasons.push({
      text: `${gaps.length} catalog service(s) have no own price at ${provider.name} (billed ${gaps[0].sourceLabel})${gapsWithSaving.length ? `, and ${gapsWithSaving.length} of them are cheaper at another provider` : ''}.`,
      key: gapsWithSaving.length ? 'advice.gaps_with_saving' : 'advice.gaps',
      params: { provider: provider.name, n: gaps.length, source: gaps[0].sourceLabel, saving: gapsWithSaving.length },
      sourceKey: 'price_source.' + (gaps[0].source === 'provider' ? 'provider' : gaps[0].source === 'parent' ? 'parent' : 'contract'),
      source: 'Provider price lists',
      tone: gapsWithSaving.length ? 'warn' : 'info',
    });
  }
  const dearer = comparisons.filter((c) => c.position.dearer === 0 && c.position.cheaper > 0);
  if (dearer.length) {
    reasons.push({
      text: `${dearer.length} service(s) where ${provider.name} is the highest in the network: ${dearer.slice(0, 3).map((c) => `${c.service.name} (${formatEGP(c.position.row.price)})`).join(', ')}.`,
      key: 'advice.dearer',
      params: { provider: provider.name, n: dearer.length, list: dearer.slice(0, 3).map((c) => `${c.service.name} (${formatEGP(c.position.row.price)})`).join(', ') },
      source: 'Provider price lists',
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
      label: 'Price review',
      labelKey: 'advice.price_review',
      headline: comparisons.length || gaps.length
        ? `${provider.name}: ${comparisons.length} service(s) at its own price, and ${gaps.length} at the contract price — ${dearer.length} priced above the network.`
        : `There is not enough price data for this provider.`,
      headlineKey: comparisons.length || gaps.length ? 'advice.headline' : 'advice.headline_empty',
      headlineParams: { provider: provider.name, own: comparisons.length, contract: gaps.length, dearer: dearer.length },
      nextStep: 'Review the flagged services and adjust the price in the price list form below — the assistant only compares.',
      nextStepKey: 'advice.next_step',
    },
  };
}

// ===== Chat texts =====
export function dictionaryText(brief) {
  if (!brief) return 'I cannot find the catalog.';
  const lines = [brief.advice.headline];
  if (brief.issues.length) {
    lines.push('Findings:');
    brief.issues.slice(0, 12).forEach((i, n) => lines.push(`${n + 1}) ${i.message} [source: ${i.source}]`));
    if (brief.issues.length > 12) lines.push(`and ${brief.issues.length - 12} more finding(s).`);
  }
  lines.push(brief.advice.nextStep);
  return lines.join('\n');
}

export function comparisonText(brief, providerId = null) {
  if (!brief) return 'I cannot find that service in the catalog.';
  const lines = [brief.advice.headline];
  brief.reasons.forEach((r, i) => lines.push(`${i + 1}) ${r.text} [source: ${r.source}]`));
  if (providerId) {
    const pos = providerPosition(brief, providerId);
    if (pos) lines.push(`Where the selected provider sits: ${pos.text} [source: Provider price lists]`);
  }
  lines.push(brief.advice.nextStep);
  return lines.join('\n');
}

export function providerNetworkText(brief) {
  if (!brief) return 'I cannot find that provider.';
  const lines = [brief.advice.headline];
  brief.reasons.forEach((r, i) => lines.push(`${i + 1}) ${r.text} [source: ${r.source}]`));
  if (brief.gapsWithSaving.length) {
    lines.push('Services with no own price where another provider is cheaper:');
    brief.gapsWithSaving.slice(0, 6).forEach((g, i) => lines.push(`${i + 1}) ${g.service.name} — ${g.position.text}`));
  }
  lines.push(brief.advice.nextStep);
  return lines.join('\n');
}

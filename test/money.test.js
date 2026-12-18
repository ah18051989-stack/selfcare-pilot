import test from 'node:test';
import assert from 'node:assert/strict';
import { computeClaim, parseAmountToPiasters, parsePercentToBps, formatEGP } from '../src/lib/money.js';

test('computeClaim: خصم تعاقد + مصاريف إدارية + تحمل بسقف', () => {
  const r = computeClaim({
    invoicePiasters: 120000, // 1200.00
    contractPricePiasters: 100000, // 1000.00
    patientShareBps: 2000, // 20%
    patientShareCapPiasters: 15000, // 150.00
    adminFeeBps: 500, // 5%
  });
  assert.equal(r.billable, 100000);
  assert.equal(r.discount, 20000);
  assert.equal(r.adminFee, 5000);
  assert.equal(r.shareUncapped, 20000);
  assert.equal(r.patientShare, 15000);
  assert.equal(r.capped, true);
  assert.equal(r.netPayable, 80000); // 1000 - 50 - 150
});

test('computeClaim: فاتورة أقل من سعر التعاقد مفيش خصم', () => {
  const r = computeClaim({
    invoicePiasters: 80000,
    contractPricePiasters: 100000,
    patientShareBps: 1000,
    patientShareCapPiasters: null,
    adminFeeBps: 500,
  });
  assert.equal(r.billable, 80000);
  assert.equal(r.discount, 0);
  assert.equal(r.patientShare, 8000);
  assert.equal(r.adminFee, 4000);
  assert.equal(r.netPayable, 68000);
});

test('computeClaim: صافي الوثيقة ما ينزلش تحت الصفر', () => {
  const r = computeClaim({
    invoicePiasters: 10000,
    contractPricePiasters: 10000,
    patientShareBps: 9000,
    patientShareCapPiasters: null,
    adminFeeBps: 2000,
  });
  assert.equal(r.netPayable, 0);
});

test('تحويل المبالغ: أرقام عربية ولاتينية', () => {
  assert.equal(parseAmountToPiasters('1200.50'), 120050);
  assert.equal(parseAmountToPiasters('1,200.50'), 120050);
  assert.equal(parseAmountToPiasters('١٢٠٠٫٥'), 120050);
  assert.equal(parseAmountToPiasters('0'), null);
  assert.equal(parseAmountToPiasters('-5'), null);
  assert.equal(parseAmountToPiasters('abc'), null);
  assert.equal(parseAmountToPiasters('12.345'), null);
});

test('تحويل النسب', () => {
  assert.equal(parsePercentToBps('20'), 2000);
  assert.equal(parsePercentToBps('5.5'), 550);
  assert.equal(parsePercentToBps('0'), 0);
  assert.equal(parsePercentToBps('101'), null);
  assert.equal(parsePercentToBps('x'), null);
});

test('تنسيق المبلغ', () => {
  assert.equal(formatEGP(80000), '800.00\u00A0EGP');
});

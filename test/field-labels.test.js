import test from 'node:test';
import assert from 'node:assert/strict';
import { fieldLabel } from '../src/i18n/field-labels.js';

test('field labels are Arabic for known route field identifiers', () => {
  assert.equal(fieldLabel('ar', 'company'), 'الشركة');
  assert.equal(fieldLabel('ar', 'email'), 'البريد الإلكتروني');
  assert.equal(fieldLabel('ar', 'Policy Number'), 'رقم الوثيقة');
  assert.equal(fieldLabel('ar', 'ID'), 'المعرّف');
});

test('field labels stay as passed for English and for unknown identifiers', () => {
  assert.equal(fieldLabel('en', 'company'), 'company');
  assert.equal(fieldLabel('ar', 'something else'), 'something else');
  assert.equal(fieldLabel(undefined, 'amount'), 'amount');
});

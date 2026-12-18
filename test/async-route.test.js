import test from 'node:test';
import assert from 'node:assert/strict';
import { wrapAsync } from '../src/lib/async-route.js';

test('a rejected async handler reaches next(err) instead of escaping', async () => {
  const boom = new Error('boom');
  const wrapped = wrapAsync(async () => { throw boom; });
  const err = await new Promise((resolve) => wrapped({}, {}, resolve));
  assert.equal(err, boom);
});

test('a synchronous throw is passed on the same way', async () => {
  const boom = new Error('sync');
  const wrapped = wrapAsync(() => { throw boom; });
  const err = await new Promise((resolve) => wrapped({}, {}, resolve));
  assert.equal(err, boom);
});

test('error-handling middleware keeps its four-argument shape', () => {
  const mw = (err, req, res, next) => next(err);
  assert.equal(wrapAsync(mw), mw);
});

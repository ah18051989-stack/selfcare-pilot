import express from 'express';

// Express 4 does not catch a rejected promise from an async route handler: the throw escapes
// the request and, on Node 22, ends the whole process. Any validation error on an async route
// (creating a user, changing a password) then takes the platform down for everyone instead of
// showing the message. This wraps every handler so a rejection reaches the normal error page.

export function wrapAsync(fn) {
  if (typeof fn !== 'function') return fn;
  if (fn.length >= 4) return fn; // error-handling middleware keeps its (err, req, res, next) shape
  return function wrapped(req, res, next) {
    let out;
    try {
      out = fn.call(this, req, res, next);
    } catch (err) {
      next(err);
      return;
    }
    if (out && typeof out.then === 'function') out.catch(next);
  };
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'all', 'use', 'head', 'options'];

export function patchExpressAsync() {
  const proto = Object.getPrototypeOf(express.Router());
  for (const method of METHODS) {
    const original = proto[method];
    if (!original || original.__asyncPatched) continue;
    const patched = function (...args) {
      return original.apply(this, args.map((a) => wrapAsync(a)));
    };
    patched.__asyncPatched = true;
    proto[method] = patched;
  }
}

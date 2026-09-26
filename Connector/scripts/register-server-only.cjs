const Module = require('module');
const path = require('path');
const stub = path.join(__dirname, 'server-only-stub.cjs');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  if (request === 'server-only') return stub;
  return resolve.call(this, request, parent, isMain, options);
};

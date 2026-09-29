import assert from 'node:assert/strict';
import test from 'node:test';
import { isBenignBrowserNoise } from './browser-acceptance';

test('expected auth denial noise does not fail otherwise passing browser workflows', () => {
  assert.equal(isBenignBrowserNoise('Failed to load resource: the server responded with a status of 401 (Unauthorized)'), true);
  assert.equal(isBenignBrowserNoise('Failed to load resource: the server responded with a status of 500 (Internal Server Error)'), false);
});

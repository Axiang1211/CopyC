import test from 'node:test';
import assert from 'node:assert/strict';
import { PRODUCTS } from '../worker/account-core.js';
import { activeSubscription, keyUserId, msConfig, msToken, purchasesFrom, resetMsCache } from '../worker/ms-store.js';

const b64url = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const DAY = 86_400_000;

test('reads the CopyC account id from a Store ID key', () => {
  const key = `${b64url({ alg: 'RS256' })}.${b64url({ 'http://schemas.microsoft.com/marketplace/2015/08/claims/key/userId': 'acc1' })}.sig`;
  assert.equal(keyUserId(key), 'acc1');
  assert.equal(keyUserId('garbage'), '');
});

test('needs all three settings', () => {
  assert.equal(msConfig({ MS_STORE_TENANT_ID: 't', MS_STORE_CLIENT_ID: 'c' }), null);
  assert.deepEqual(msConfig({ MS_STORE_TENANT_ID: 't', MS_STORE_CLIENT_ID: 'c', MS_STORE_CLIENT_SECRET: 's' }), { tenant: 't', id: 'c', secret: 's' });
});

test('one-time add-ons are recorded once and consumed; subscriptions per paid month', () => {
  const now = Date.parse('2027-03-20T00:00:00Z');
  const items = [
    { itemId: 'i1', productId: '9X', productType: 'UnmanagedConsumable', inAppOfferToken: 'top.dreamsworld.copyc.tip.2', transactionId: 'tx1', acquiredDate: '2027-03-01T00:00:00Z', status: 'Active' },
    { itemId: 'i2', productId: '9Y', productType: 'Durable', inAppOfferToken: 'top.dreamsworld.copyc.monthly.1', startDate: '2027-01-01T00:00:00Z', endDate: '2027-04-01T00:00:00Z', status: 'Active' },
    { itemId: 'i3', productId: '9Z', productType: 'Durable', inAppOfferToken: 'something.else', startDate: '2027-01-01T00:00:00Z', endDate: '2027-04-01T00:00:00Z' },
  ];
  const out = purchasesFrom(items, PRODUCTS, now);
  assert.deepEqual(out.map((p) => [p.tx, p.product, p.consume]), [
    ['c:tx1', 'top.dreamsworld.copyc.tip.2', true],
    ['s:i2:1', 'top.dreamsworld.copyc.monthly.1', false],
    ['s:i2:2', 'top.dreamsworld.copyc.monthly.1', false],
    ['s:i2:3', 'top.dreamsworld.copyc.monthly.1', false],
  ]);
  assert.deepEqual(activeSubscription(items, now), { productId: 'top.dreamsworld.copyc.monthly.1', endsAt: Date.parse('2027-04-01T00:00:00Z'), autoRenew: true });
  assert.equal(activeSubscription(items, now, [{ productId: '9Y', autoRenew: false, recurrenceState: 'Active' }]).autoRenew, false);
  assert.equal(activeSubscription(items, Date.parse('2027-04-02T00:00:00Z')), null);
});

test('revoked purchases are marked, not consumed', () => {
  const out = purchasesFrom(
    [{ itemId: 'i1', productType: 'UnmanagedConsumable', inAppOfferToken: 'top.dreamsworld.copyc.tip.1', transactionId: 't', status: 'Revoked' }],
    PRODUCTS,
  );
  assert.equal(out[0].revoked, true);
  assert.equal(out[0].consume, false);
  assert.equal(activeSubscription([{ inAppOfferToken: 'top.dreamsworld.copyc.monthly.1', endDate: new Date(Date.now() + 9 * DAY).toISOString(), status: 'Revoked' }]), null);
});

test('client-credentials token is cached per audience', async () => {
  resetMsCache();
  let calls = 0;
  const fake = async (url, init) => {
    calls += 1;
    assert.match(url, /login\.microsoftonline\.com\/t\/oauth2\/token$/);
    assert.equal(init.body.get('grant_type'), 'client_credentials');
    return new Response(JSON.stringify({ access_token: `tok-${init.body.get('resource')}`, expires_in: 3600 }));
  };
  const cfg = { tenant: 't', id: 'c', secret: 's' };
  assert.equal(await msToken(cfg, 'aud1', fake), 'tok-aud1');
  assert.equal(await msToken(cfg, 'aud1', fake), 'tok-aud1');
  assert.equal(await msToken(cfg, 'aud2', fake), 'tok-aud2');
  assert.equal(calls, 2);
});

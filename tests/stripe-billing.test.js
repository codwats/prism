import test from 'node:test';
import assert from 'node:assert/strict';

import { isLiveKey, isMissingCustomer, missingEnv, safeReturnPath, subscriptionRow } from '../netlify/edge-functions/lib/stripe-helpers.js';

test('safeReturnPath allows same-site paths only', () => {
	assert.equal(safeReturnPath('/profile.html'), '/profile.html');
	assert.equal(safeReturnPath('/profile.html?tab=sub'), '/profile.html?tab=sub');
	assert.equal(safeReturnPath('https://evil.example/phish'), null);
	assert.equal(safeReturnPath('//evil.example/phish'), null);
	assert.equal(safeReturnPath('profile.html'), null);
	assert.equal(safeReturnPath(null), null);
	assert.equal(safeReturnPath(42), null);
});

test('subscriptionRow maps a pre-Basil subscription', () => {
	const sub = {
		id: 'sub_123',
		status: 'active',
		cancel_at_period_end: true,
		current_period_end: 1767225600, // 2026-01-01T00:00:00Z
		items: { data: [{ price: { id: 'price_abc', recurring: { interval: 'year', interval_count: 1 } } }] }
	};
	const row = subscriptionRow(sub, 'user-1', 1751760000); // 2025-07-06
	assert.deepEqual(row, {
		user_id: 'user-1',
		stripe_subscription_id: 'sub_123',
		status: 'active',
		price_id: 'price_abc',
		billing_interval: 'year',
		current_period_end: '2026-01-01T00:00:00.000Z',
		cancel_at_period_end: true,
		updated_at: '2025-07-06T00:00:00.000Z'
	});
});

test('subscriptionRow reads current_period_end from items on Basil API', () => {
	const sub = {
		id: 'sub_456',
		status: 'canceled',
		items: { data: [{ price: { id: 'price_abc' }, current_period_end: 1767225600 }] }
	};
	const row = subscriptionRow(sub, 'user-1', 1751760000);
	assert.equal(row.status, 'canceled');
	assert.equal(row.current_period_end, '2026-01-01T00:00:00.000Z');
});

test('subscriptionRow tolerates missing items and period end', () => {
	const row = subscriptionRow({ id: 'sub_789', status: 'active' }, 'user-1', 1751760000);
	assert.equal(row.price_id, null);
	assert.equal(row.billing_interval, null);
	assert.equal(row.current_period_end, null);
	assert.equal(row.cancel_at_period_end, false);
});

test('missingEnv names every unset or empty variable, in order', () => {
	const env = { A: 'set', B: '', D: 'set' };
	assert.deepEqual(missingEnv(['A', 'B', 'C', 'D'], (name) => env[name]), ['B', 'C']);
});

test('missingEnv returns an empty list when everything is set', () => {
	assert.deepEqual(missingEnv(['A'], () => 'x'), []);
});

test('isMissingCustomer matches only a missing customer (#258)', () => {
	// The live-key-on-test-customer error from #253.
	assert.equal(isMissingCustomer({
		code: 'resource_missing',
		param: 'customer',
		message: "No such customer: 'cus_123'; a similar object exists in test mode, but a live mode key was used to make this request."
	}), true);
	assert.equal(isMissingCustomer({ code: 'resource_missing', param: 'line_items[0][price]' }), false);
	assert.equal(isMissingCustomer({ code: 'card_declined', param: 'customer' }), false);
	assert.equal(isMissingCustomer(undefined), false);
	assert.equal(isMissingCustomer(null), false);
});

test('isLiveKey accepts live secret and restricted keys only', () => {
	assert.equal(isLiveKey('sk_live_abc'), true);
	assert.equal(isLiveKey('rk_live_abc'), true);
	assert.equal(isLiveKey('sk_test_abc'), false);
	assert.equal(isLiveKey('rk_test_abc'), false);
	assert.equal(isLiveKey(undefined), false);
});

test('subscriptionRow carries paused and resumed statuses through (#203)', () => {
	const paused = subscriptionRow({ id: 'sub_1', status: 'paused' }, 'user-1', 1751760000);
	assert.equal(paused.status, 'paused');
	const resumed = subscriptionRow({ id: 'sub_1', status: 'active' }, 'user-1', 1751760100);
	assert.equal(resumed.status, 'active');
	// The out-of-order guard compares updated_at: the later event must sort after.
	assert.ok(resumed.updated_at > paused.updated_at);
});

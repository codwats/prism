// #585: pages other than build.html say when the cloud load failed, and offer a retry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { reset, failReads } from './helpers/two-devices.mjs';

// layout.js reads matchMedia at import
let reloads = 0;
// Added to the harness's window, which carries the fake Supabase client
Object.assign(globalThis.window, {
	matchMedia: () => ({ matches: false, addEventListener() {} }),
	addEventListener() {},
	location: { hash: '', pathname: '/profile.html', reload: () => { reloads++; } },
});

const { ensureAuthReady } = await import('../js/modules/auth.js');
const S = await import('../js/modules/storage.js');
const { initCloudLoadNotice, renderCloudLoadNotice } = await import('../js/layout.js');

await ensureAuthReady();

const main = { children: [], prepend(el) { this.children.unshift(el); } };
const element = () => ({
	listeners: {},
	children: [],
	setAttribute() {},
	append(...els) { this.children.push(...els); },
	addEventListener(type, cb) { this.listeners[type] = cb; },
	remove() { main.children = main.children.filter((c) => c !== this); },
});
let syncStatus = null; // build.html's own indicator
globalThis.document = {
	createElement: element,
	querySelector: (sel) => (sel === 'main' ? main : null),
	getElementById: (id) => (id === 'sync-status' ? syncStatus : main.children.find((c) => c.id === id) ?? null),
};

test('build.html, with its own indicator, gets no second message', async () => {
	reset();
	syncStatus = {};
	initCloudLoadNotice();
	failReads.on = true;
	await S.syncWithSupabase();
	assert.equal(main.children.length, 0);
	syncStatus = null;
});

test('a failed load shows one message; Retry keeps it until a load works, then reloads', async () => {
	reset();
	initCloudLoadNotice();
	failReads.on = true;
	await S.syncWithSupabase();
	await S.syncWithSupabase();
	assert.equal(main.children.length, 1);
	const [text, retry] = main.children[0].children;
	assert.match(text.textContent, /Changes stay on this device for now\./, "true for an account that is not a Member too");

	await retry.listeners.click();
	assert.equal(main.children.length, 1);
	assert.equal(reloads, 0);

	failReads.on = false;
	await retry.listeners.click();
	assert.equal(reloads, 1);
});

test('a load that works from elsewhere on the page (a redeemed code) clears the message', async () => {
	reset();
	initCloudLoadNotice();
	failReads.on = true;
	await S.syncWithSupabase();
	assert.equal(main.children.length, 1);
	failReads.on = false;
	await S.syncWithSupabase();
	renderCloudLoadNotice();
	assert.equal(main.children.length, 0);
});

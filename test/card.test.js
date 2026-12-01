import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCard, dayOf } from '../utils/card.js';

const NOW = Date.UTC(2026, 10, 20, 10, 46);
const H = 3600000;
const accounts = [
    { name: 'Meteor 1', accountId: 'alice.near', addedBy: 7 },
    { name: 'Meteor <2>', addedBy: 7 },
    { name: 'Other', accountId: 'bob.near', addedBy: 9 },
];
const claims = [
    { at: NOW - 30 * H, account: 'Meteor 1', chatId: 7, state: 'verified', claimed: 5, balance: 40 },
    { at: NOW - 4 * H, account: 'Meteor 1', chatId: 7, state: 'verified', claimed: 0.1, balance: 40.1 },
    { at: NOW - 1 * H, account: 'Meteor 1', chatId: 7, state: 'verified', claimed: 0.1234, balance: 40.2234 },
    { at: NOW - 2 * H, account: 'Meteor <2>', chatId: 7, state: 'unknown', claimed: null, balance: null },
    { at: NOW - 1 * H, account: 'Other', chatId: 9, state: 'verified', claimed: 9, balance: 99 },
];
const schedule = {
    'Meteor 1': new Date(NOW + 2 * H).toISOString(),
    'Meteor <2>': new Date(NOW - 60000).toISOString(),
};
const card = buildCard({
    chatId: 7,
    accounts,
    claims,
    nextClaimOf: (name) => schedule[name] || false,
    now: NOW,
});

test('card scopes claims to today and this chat only', () => {
    assert.match(card, /<b>3<\/b> claims today · <b>\+0\.2234 MOON<\/b>/);
    assert.doesNotMatch(card, /Other/);
    assert.doesNotMatch(card, /bob\.near/);
    assert.match(card, /Fri 20 Nov|20 Nov/);
});

test('card displays NEAR ID, balance, gains, and next claim', () => {
    assert.match(card, /<b>Meteor 1<\/b> · 2 claims · \+0\.2234 MOON\n {6}alice\.near · balance 40\.2234 · next 12:46/);
});

test('card escapes HTML names and flags unchecked claims', () => {
    assert.match(card, /<b>Meteor &lt;2&gt;<\/b> · 1 claim\n {6}due now · 1 not double-checked/);
});

test('card handles custom headers and empty chats', () => {
    assert.match(buildCard({ chatId: 7, accounts, claims, nextClaimOf: () => false, now: NOW, header: '📊 Status' }), /^📊 Status\n/);
    assert.match(buildCard({ chatId: 1, accounts, claims, nextClaimOf: () => false, now: NOW }), /No accounts yet\./);
});

test('dayOf returns UTC date', () => {
    assert.equal(dayOf(Date.UTC(2026, 10, 20, 23, 59)), '2026-11-20');
    assert.equal(dayOf(Date.UTC(2026, 10, 21, 0, 0)), '2026-11-21');
});

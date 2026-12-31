import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/database.mjs';
import { channelAccounts } from '../lib/channels/accounts.mjs';
import { collectChannelOrders } from '../lib/channels/collection.mjs';
import { verifyCoupangManualSplit } from '../lib/channels/coupang-manual.mjs';
import { date, store } from './fixtures/channel-coupang.mjs';

async function setup(t) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T02:00:00Z') });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const { client, sheets, sent } = store();
  const sheet = sheets[0];
  sheet.orderItems[0].shippingCount = 2;
  const [account] = channelAccounts([{ provider: 'coupang', store: 'default', client, canConfirm: true }]);
  await collectChannelOrders(db, { account, from: '2026-12-27', to: date, confirm: true });
  const row = db.prepare("SELECT id,order_json FROM order_intake_items WHERE order_id='1001'").get();
  const unit = { ...JSON.parse(row.order_json), accountId: account.id, provider: account.provider, itemId: row.id,
    boxIds: [101, 102], physical: ['45681111111', '45682222222'], deliveryCompanyCode: 'KGB', trackingNumber: '45681111111' };
  Object.assign(sheet, { status: 'DEPARTURE', invoiceNumber: unit.physical[1], deliveryCompanyName: '로젠택배' });
  const check = (changes = {}, box = 101, number = unit.physical[0], selected = account) =>
    verifyCoupangManualSplit(db, selected, { ...unit, ...changes }, box, number);
  return { check, unit, account, sheet, sent };
}

test('쿠팡 동일 옵션 실물 2상자 중 WING 두 번째 대표 송장으로 두 상자를 각각 확인한다', async t => {
  const { check, unit, sheet, sent } = await setup(t);
  assert.equal(await check(), true);
  assert.equal(await check({}, 102, unit.physical[1]), true);
  assert.equal(await check({}, 102, unit.physical[0]), false);
  assert.equal(await check({}, 103), false);
  sheet.invoiceNumber = unit.physical[0];
  assert.equal(await check({}, 102, unit.physical[1]), true);
  assert.equal(sent.length, 0);
});

test('다른 계정·상품·수량·중복 실물 송장·다른 택배사는 쿠팡 수동 인계 근거가 되지 않는다', async t => {
  const { check, unit, account } = await setup(t);
  for (const changes of [{ provider: 'naver' }, { store: 'other' }, { accountId: 'coupang:other' }, { itemId: -1 },
    { productOrderId: 'other' }, { externalOptionId: '9999' }, { shippingGroupId: '1002' }, { quantity: 3 },
    { boxIds: [101, 101] }, { physical: [unit.physical[0], unit.physical[0]] }, { deliveryCompanyCode: 'CJGLS' }]) {
    assert.equal(await check(changes), false, JSON.stringify(changes));
  }
  assert.equal(await check({}, 101, unit.physical[0], { ...account, provider: 'naver' }), false);
});

test('WING 미발송·조회 실패·송장 불일치·잔량 변경·클레임·중복 옵션은 확인하지 않는다', async t => {
  const { check, unit, account, sheet } = await setup(t);
  const [order] = await account.client.getOrderDetails([unit]);
  const verify = getOrderDetails => check({}, 101, unit.physical[0], { ...account, client: { getOrderDetails } });
  for (const change of [{ status: 'INSTRUCT' }, { quantity: 1 }, { validQuantity: false }, { sequenceNo: '002' },
    { deliveryCompanyCode: 'CJGLS' }, { trackingNumber: '45689999999' }, { claimStatus: 'RETURN_REQUEST' },
    { claimStatus: 'CANCEL_REQUEST' }, { claimStatus: 'RELEASE_STOP_UNCHECKED' }, { store: 'other' }]) {
    assert.equal(await verify(async () => [{ ...order, ...change }]), false, JSON.stringify(change));
  }
  for (const rows of [[], [order, order], [order, { ...order, externalOptionId: '9999' }], [null]]) {
    assert.equal(await verify(async () => rows), false);
  }
  assert.equal(await verify(async () => { throw new Error('조회 실패'); }), false);
  sheet.orderItems[0].cancelCount = 1;
  assert.equal(await check(), false);
});

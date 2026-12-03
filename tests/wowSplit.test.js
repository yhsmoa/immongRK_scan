/**
 * 와우출고 박스 나누기 계산 단위 테스트 — 프레임워크 없이 node 로 실행
 *   node tests/wowSplit.test.js
 */
const assert = require('assert');
const { parseRequest, nextBoxNo, sumLines, lineOps, MAX_CARDS } = require('../wowSplit');

const SIZES = ['극소', '소', '중', '대', '대2'];
const U = '11111111-1111-4111-8111-111111111111';
const P1 = '22222222-2222-4222-8222-222222222222';
const P2 = '33333333-3333-4333-8333-333333333333';
const L1 = '44444444-4444-4444-8444-444444444444';
const card = (over = {}) => Object.assign({ product_id: P1, location_id: L1, plan_qty: 5, move_qty: 2 }, over);
const body = (over = {}) => Object.assign({ userId: U, orderNumber: ' 149386603 ', fromBoxNo: 1, boxSize: '중', worker: '王', cards: [card()] }, over);
const parse = (over) => parseRequest(body(over), SIZES);

let n = 0;
function test(name, fn) { fn(); n++; console.log('ok -', name); }

test('요청: 정상 — 값 정리 · 옮길 수량 합', () => {
  const r = parse({ cards: [card(), card({ product_id: P2, location_id: null, plan_qty: '3', move_qty: '3' })] });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.value, {
    userId: U, orderNumber: '149386603', fromBoxNo: 1, boxSize: '중', worker: '王', moveQty: 5,
    cards: [{ product_id: P1, location_id: L1, plan_qty: 5, move_qty: 2 }, { product_id: P2, location_id: null, plan_qty: 3, move_qty: 3 }],
  });
});

test('요청: 박스번호는 양의 정수만', () => {
  for (const v of [0, -1, 1.5, '1.5', '2개', '', null, undefined]) assert.strictEqual(parse({ fromBoxNo: v }).ok, false, String(v));
  assert.strictEqual(parse({ fromBoxNo: '7' }).value.fromBoxNo, 7);
});

test('요청: 사업자 · 발주번호 · 박스 크기', () => {
  assert.strictEqual(parse({ userId: 'x' }).ok, false);
  assert.strictEqual(parse({ orderNumber: '  ' }).ok, false);
  assert.strictEqual(parse({ boxSize: '특대' }).ok, false);
  assert.strictEqual(parse({ boxSize: '' }).ok, false);
});

test('요청: 카드 — 없음 · 수량 범위 · 중복 · 한도', () => {
  assert.strictEqual(parse({ cards: [] }).ok, false);
  assert.strictEqual(parse({ cards: 'x' }).ok, false);
  assert.strictEqual(parse({ cards: [card({ move_qty: 0 })] }).ok, false);
  assert.strictEqual(parse({ cards: [card({ move_qty: 6 })] }).ok, false, '몫보다 많이 옮길 수 없다');
  assert.strictEqual(parse({ cards: [card({ plan_qty: 0 })] }).ok, false);
  assert.strictEqual(parse({ cards: [card({ product_id: 'p' })] }).ok, false);
  assert.strictEqual(parse({ cards: [card({ location_id: 'l' })] }).ok, false);
  assert.strictEqual(parse({ cards: [card(), card({ product_id: P1.toUpperCase() })] }).ok, false, '같은 카드 두 번 (대소문자 무시)');
  assert.strictEqual(parse({ cards: [card(), card({ location_id: null })] }).ok, true, '선반이 다르면 다른 카드');
  assert.strictEqual(parse({ cards: [card({ location_id: '' })] }).value.cards[0].location_id, null, '빈 선반 = 선반 없음');
  assert.strictEqual(parse({ cards: Array.from({ length: MAX_CARDS + 1 }, () => card()) }).ok, false);
});

test('요청: 작업자 이름은 40자까지, 없으면 빈 값', () => {
  assert.strictEqual(parse({ worker: 'a'.repeat(50) }).value.worker.length, 40);
  assert.strictEqual(parse({ worker: undefined }).value.worker, '');
  assert.strictEqual(parseRequest(null, SIZES).ok, false);
});

test('새 박스 번호 = 최대 + 1', () => {
  assert.strictEqual(nextBoxNo([1, 2, 5]), 6);
  assert.strictEqual(nextBoxNo([]), 1);
  assert.strictEqual(nextBoxNo(['3', null, 2]), 4);
});

test('줄 합치기: 바코드별 합 · 0 이하는 뺀다', () => {
  assert.deepStrictEqual(sumLines([{ barcode: 'A', qty: 2 }, { barcode: 'B', qty: 0 }, { barcode: ' A ', qty: '3' }, { barcode: '', qty: 9 }]), [{ barcode: 'A', qty: 5 }]);
  assert.deepStrictEqual(sumLines(null), []);
});

test('할 일: 새 박스(줄 없음) → 전부 add', () => {
  assert.deepStrictEqual(lineOps([], [{ barcode: 'A', qty: 2 }, { barcode: 'B', qty: 1 }]), { add: [{ barcode: 'A', qty: 2 }, { barcode: 'B', qty: 1 }], set: [], del: [] });
});

test('할 일: 원래 박스 — 줄어든 줄 set · 다 옮긴 줄 del · 그대로인 줄은 안 건드린다', () => {
  const a = { id: 1, barcode: 'A', qty: 5 }, b = { id: 2, barcode: 'B', qty: 3 }, c = { id: 3, barcode: 'C', qty: 1 };
  assert.deepStrictEqual(lineOps([a, b, c], [{ barcode: 'A', qty: 2 }, { barcode: 'C', qty: 1 }]), { add: [], set: [{ item: a, qty: 2 }], del: [b] });
});

test('할 일: 이미 원하는 상태면 아무것도 없다 (다시 해도 같다)', () => {
  const items = [{ id: 1, barcode: 'A', qty: 2 }, { id: 2, barcode: 'C', qty: 1 }];
  assert.deepStrictEqual(lineOps(items, [{ barcode: 'C', qty: 1 }, { barcode: 'A', qty: 2 }]), { add: [], set: [], del: [] });
});

test('할 일: 쓰다 끊긴 새 박스 — 일부만 들어가 있어도 나머지만 채운다', () => {
  const a = { id: 9, barcode: 'A', qty: 2 };
  assert.deepStrictEqual(lineOps([a], [{ barcode: 'A', qty: 2 }, { barcode: 'B', qty: 4 }]), { add: [{ barcode: 'B', qty: 4 }], set: [], del: [] });
});

test('할 일: 같은 바코드 줄이 둘이면 뒤엣것을 지운다', () => {
  const a1 = { id: 1, barcode: 'A', qty: 2 }, a2 = { id: 2, barcode: 'A', qty: 7 };
  assert.deepStrictEqual(lineOps([a1, a2], [{ barcode: 'A', qty: 3 }]), { add: [], set: [{ item: a1, qty: 3 }], del: [a2] });
});

console.log(`\n${n} tests passed`);

/**
 * CN입고 엑셀 해석 규칙 단위 테스트 — 프레임워크 없이 node 로 실행
 *   node tests/cnInboundImport.test.js
 */
const assert = require('assert');
const XLSX = require('xlsx');
const C = require('../cnInboundImport');

let n = 0;
function test(name, fn) { fn(); n++; console.log('ok -', name); }

// 배열 → 실제 xlsx 바이트 → readWorkbook (화면과 같은 길)
function book(sheets) {
  const wb = XLSX.utils.book_new();
  for (const [name, aoa, merges, origin] of sheets) {
    const ws = XLSX.utils.aoa_to_sheet(aoa, origin ? { origin } : undefined);
    if (merges) ws['!merges'] = merges.map(XLSX.utils.decode_range);
    XLSX.utils.book_append_sheet(wb, ws, name);
  }
  return C.readWorkbook(XLSX, XLSX.write(wb, { type: 'array', bookType: 'xlsx' }));
}
const map = (m) => ({ ...C.emptyMapping(), ...m });
const pick = (items) => items.map((i) => [i.box_name, i.barcode, i.quantity]);

// ── 출고완료 엑셀 (구매대행 [xlsx]) 모양 ──
const SHIPPED_HEAD = ['박스번호', '마스터박스', '주문번호', '옵션id', '바코드', '상품명', '옵션명', '단가', '품목', '쉽먼트사이즈', '입고', '출고개수', '전체'];
const shipped = () => book([['출고완료', [SHIPPED_HEAD,
  ['BR-X-03', '', 'BR-261113-0104', '', 'R255853180085', '티셔츠 E6F015, 베이지, 160', '베이지, 160', 12.8, '', '', 0, 15, 0],
  ['BR-X-04', '', 'BR-261113-0105', '', 'R255853180086', '티셔츠 E6F016', '네이비, 130', 12.8, '', '', 0, 30, 0]]]])[0];

test('머리글로 열을 추측하되 수량은 사람이 고른다 (박스번호 ≠ 마스터박스)', () => {
  const s = shipped();
  assert.strictEqual(C.detectHeaderRow(s), 0);
  const m = C.autoMapping(s, 0);
  assert.deepStrictEqual(m, map({ box: 0, barcode: 4, name: 5, option: 6, order: 2 }));
  assert.deepStrictEqual(C.missingRoles(m), ['qty']);
  assert.strictEqual(C.nextRole(m), 'qty');
});

test('수량 열을 누르면 그 열로 읽는다 · 옵션은 상품명에 없을 때만 붙인다', () => {
  const s = shipped();
  const m = C.toggleColumn(C.autoMapping(s, 0), 11);
  assert.strictEqual(m.qty, 11);
  const p = C.parseRows(s, 0, m);
  assert.deepStrictEqual(pick(p.items), [['BR-X-03', 'R255853180085', 15], ['BR-X-04', 'R255853180086', 30]]);
  assert.deepStrictEqual(p.items.map((i) => i.product_name), ['티셔츠 E6F015, 베이지, 160', '티셔츠 E6F016, 네이비, 130']);
  assert.strictEqual(p.items[0].order_number, 'BR-261113-0104');
  assert.deepStrictEqual([p.totalQty, p.boxCount, p.errors.length], [45, 2, 0]);
});

test('수량을 잘못 골라 전부 0 이면 올릴 행이 없다 (조용히 0 으로 저장하지 않음)', () => {
  const s = shipped();
  const p = C.parseRows(s, 0, C.toggleColumn(C.autoMapping(s, 0), 10));
  assert.deepStrictEqual([p.items.length, p.zeroRows], [0, [2, 3]]);
});

// ── 예전 고정 양식 (Sheet3 · A=팔렛 B=박스명 C=중국번호 H=상품명 J=수량 K=바코드) ──
const oldRow = (a, b, c, h, j, k) => [a, b, c, '', '', '', '', h, '', j, k];
const oldRows = [
  oldRow('(팔레트)BR25-1', 'BR1', '261116BR3761-2', '니트 R6W185, 그레이, FREE', 12, 'R236140290003'),
  oldRow('(팔레트)BO25-1', 'BO1', '261116BO1', '남의 상품', 5, 'R1'),
  oldRow('(팔레트)BR25-1', 'BR2', '261116BR3762', '니트 R6W186, 블랙, FREE', '3', null),
  oldRow('합계', '', '', '', 20, ''),
];
test('예전 양식도 열만 고르면 예전과 같은 행이 나온다 (Sheet3 자동 선택 · BR 만 · 바코드 빈 행 허용)', () => {
  const sheets = book([['요약', [['x']]], ['Sheet3', [['팔렛', '박스명', '중국번호', 'D', 'E', 'F', 'G', '상품명', 'I', '수량', '바코드'], ...oldRows]]]);
  const i = C.pickSheet(sheets, null);
  assert.strictEqual(sheets[i].name, 'Sheet3');
  const m = map({ ...C.autoMapping(sheets[i], 0), qty: 9 });
  assert.deepStrictEqual(m, map({ pallet: 0, box: 1, order: 2, name: 7, qty: 9, barcode: 10 }));
  const p = C.parseRows(sheets[i], 0, m);
  // 예전 서버 코드와 같은 계산
  const old = oldRows.filter((r) => String(r[1]).startsWith('BR')).map((r) => [r[1], r[10], String(r[9])]);
  assert.deepStrictEqual(C.normalizeItems(p.items).map((x) => [x.box_name, x.barcode, x.quantity]), old);
  assert.deepStrictEqual([p.otherBoxRows, p.blankBoxRows, p.noBarcodeRows], [[3], [5], [4]]);
});

test('머리글 없는 시트 — 첫 행부터 읽는다 · 데이터 행을 머리글로 고르면 알려 준다', () => {
  const s = book([['Sheet3', oldRows]])[0];
  const m = map({ pallet: 0, box: 1, order: 2, name: 7, qty: 9, barcode: 10 });
  assert.strictEqual(C.parseRows(s, C.NO_HEADER, m).items.length, 2);
  assert.strictEqual(C.parseRows(s, 0, m).headerLooksLikeData, true);
  assert.strictEqual(C.parseRows(shipped(), 0, map({ box: 0, barcode: 4, qty: 11 })).headerLooksLikeData, false);
});

test('BR 만 끄면 다른 박스도 읽고, 박스명 빈 행은 오류', () => {
  const s = book([['Sheet3', oldRows]])[0];
  const p = C.parseRows(s, C.NO_HEADER, map({ box: 1, qty: 9, barcode: 10, name: 7 }), { ownOnly: false });
  assert.deepStrictEqual(p.items.map((i) => i.box_name), ['BR1', 'BO1', 'BR2']);
  assert.ok(p.errors.some((e) => e.row === 4 && e.column === 'B' && /박스명/.test(e.reason)));
});

test('병합된 박스명은 이어 쓰고, 병합된 수량은 이어 쓰지 않는다', () => {
  const s = book([['S', [['박스명', '바코드', '수량'], ['BR1', 'A1', 5], [null, 'A2', 7], [null, 'A3', null]], ['A2:A4', 'C3:C4']]])[0];
  const p = C.parseRows(s, 0, map({ box: 0, barcode: 1, qty: 2 }));
  assert.deepStrictEqual(pick(p.items), [['BR1', 'A1', 5], ['BR1', 'A2', 7]]);
  assert.deepStrictEqual(p.errors, [{ row: 4, column: 'C', value: '', reason: '수량이 비어 있습니다' }]);
});

test('병합이 빈 줄까지 이어져도 빈 줄은 오류가 아니다', () => {
  const s = book([['S', [['박스명', '바코드', '수량', '메모'], ['BR1', 'A1', 5], [null, null, null, 'x']], ['A2:A3']]])[0];
  const p = C.parseRows(s, 0, map({ box: 0, barcode: 1, qty: 2 }));
  assert.deepStrictEqual([p.items.length, p.errors.length], [1, 0]);
});

test('표가 B3 에서 시작해도 열 문자 · 행 번호가 엑셀과 맞다', () => {
  const s = book([['S', [['박스명', '바코드', '수량'], ['BR1', 'A1', 'abc']], null, 'B3']])[0];
  const p = C.parseRows(s, 0, map({ box: 0, barcode: 1, qty: 2 }));
  assert.deepStrictEqual(p.errors, [{ row: 4, column: 'D', value: 'abc', reason: '수량이 숫자가 아닙니다' }]);
  assert.strictEqual(C.columnLetter({ colOffset: 0 }, 26), 'AA');
});

test('수량 · 바코드 칸 검사', () => {
  const one = (barcode, qty, name) => C.parseRows(book([['S', [['박스명', '바코드', '수량', '상품명'], ['BR1', barcode, qty, name]]]])[0], 0, map({ box: 0, barcode: 1, qty: 2, name: 3 }));
  assert.strictEqual(one('A', '1,200').items[0].quantity, 1200);
  assert.strictEqual(one(8801234567890, 1).items[0].barcode, '8801234567890');
  assert.match(one('A', 1.5).errors[0].reason, /정수/);
  assert.match(one('A', -1).errors[0].reason, /음수/);
  assert.match(one('A', 8801234567890).errors[0].reason, /너무 큽니다/);
  assert.match(one(8.8e17, 1).errors[0].reason, /자릿수/);
  assert.match(one('', 1).errors[0].reason, /모두 비어/);
  assert.strictEqual(one('', 1, '니트').items[0].barcode, null);
});

test('열 다시 누르면 해제 · 같은 열 두 역할은 모순 · 지난번 머리글 기억', () => {
  const s = shipped();
  const m = C.autoMapping(s, 0);
  assert.strictEqual(C.toggleColumn(m, 4).barcode, null);
  assert.strictEqual(C.mappingConflicts(s, { ...m, qty: 4 }).length, 1);
  assert.strictEqual(C.autoMapping(s, 0, { box: '마스터박스' }).box, 1);
});

test('서버 확인 — 잘못된 행은 거절하고 저장 모양은 글자 수량', () => {
  assert.throws(() => C.normalizeItems([]), /행이 없습니다/);
  assert.throws(() => C.normalizeItems([{ row: 7, box_name: 'BR1', barcode: 'A', quantity: 0 }]), /7행.*0/);
  assert.throws(() => C.normalizeItems([{ box_name: '', barcode: 'A', quantity: 1 }]), /1번째 줄.*박스명/);
  assert.deepStrictEqual(C.normalizeItems([{ box_name: ' BR1 ', barcode: 'A', quantity: 3, id: 9, shipment_id: 1 }]),
    [{ pallet: null, box_name: 'BR1', order_number: null, product_name: null, quantity: '3', barcode: 'A' }]);
});

console.log(`\n${n}개 통과`);

/**
 * 와우출고 박스 나누기 — 계산만 하는 부분 (DB · 네트워크 없음 → tests/wowSplit.test.js)
 *   routes/rkWowSplit.js (요청 받기) · routes/rkWow.js (로켓 박스에 쓰기) 가 쓴다. 흐름은 docs/plan-wow.md §11
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CARDS = 500;    // 한 박스의 카드(상품 × 선반) 수 한도 — 이보다 많으면 잘못된 요청으로 본다
const MAX_WORKER = 40;    // 작업자 이름 길이 (모바일 입고의 worker 와 같다)

// 양의 정수만 (문자열 '3' 은 받고 '3.5' · '3개' · 0 · 음수는 null)
function posInt(v) {
  const n = typeof v === 'number' ? v : (typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// ── 요청 읽기 ──
//   body: { userId, orderNumber, fromBoxNo, boxSize, worker?, cards:[{ product_id, location_id|null, plan_qty, move_qty }] }
//     cards = 새 박스로 옮길 카드. plan_qty = 화면이 본 그 카드의 몫(구매 DB 가 저장된 값과 견준다), move_qty = 옮길 수량(1 ~ plan_qty)
//   → { ok:true, value:{ userId, orderNumber, fromBoxNo, boxSize, worker, cards, moveQty } } | { ok:false, error }
function parseRequest(body, boxSizes) {
  const b = body && typeof body === 'object' ? body : {};
  const bad = (error) => ({ ok: false, error });
  const userId = String(b.userId || '').trim();
  const orderNumber = String(b.orderNumber || '').trim();
  const fromBoxNo = posInt(b.fromBoxNo);
  const boxSize = String(b.boxSize || '').trim();
  const worker = String(b.worker || '').trim().slice(0, MAX_WORKER);
  if (!UUID_RE.test(userId)) return bad('사업자(userId)가 올바르지 않습니다.');
  if (!orderNumber || !fromBoxNo) return bad('발주번호와 박스번호가 필요합니다.');
  if (!boxSizes.includes(boxSize)) return bad(`박스 크기는 ${boxSizes.join('/')} 중 하나여야 합니다.`);
  if (!Array.isArray(b.cards) || !b.cards.length) return bad('새 박스로 옮길 상품이 없습니다.');
  if (b.cards.length > MAX_CARDS) return bad(`카드는 한 번에 ${MAX_CARDS}개까지 옮길 수 있습니다.`);

  const cards = [], seen = new Set();
  let moveQty = 0;
  for (const c of b.cards) {
    const productId = String((c && c.product_id) || '').trim();
    const locationId = c && c.location_id != null && String(c.location_id).trim() !== '' ? String(c.location_id).trim() : null;
    const planQty = posInt(c && c.plan_qty), move = posInt(c && c.move_qty);
    if (!UUID_RE.test(productId) || (locationId && !UUID_RE.test(locationId))) return bad('카드의 상품 · 선반이 올바르지 않습니다.');
    if (!planQty || !move || move > planQty) return bad('카드의 수량이 올바르지 않습니다.');
    const key = `${productId.toLowerCase()}|${locationId ? locationId.toLowerCase() : ''}`;
    if (seen.has(key)) return bad('같은 카드가 두 번 들어 있습니다.');
    seen.add(key);
    cards.push({ product_id: productId, location_id: locationId, plan_qty: planQty, move_qty: move });
    moveQty += move;
  }
  return { ok: true, value: { userId, orderNumber, fromBoxNo, boxSize, worker, cards, moveQty } };
}

// ── 새 박스 번호 = 그 발주서의 모든 박스(한국 · 위해) 번호 중 가장 큰 것 + 1 ──
function nextBoxNo(boxNos) {
  return Math.max(0, ...(boxNos || []).map((n) => posInt(n) || 0)) + 1;
}

// ── 박스 줄 합치기 — 바코드별 합 [{ barcode, qty }] (0 이하는 뺀다) ──
function sumLines(items) {
  const m = new Map();
  for (const it of items || []) {
    const bc = String(it.barcode || '').trim(), q = parseInt(it.qty, 10) || 0;
    if (bc && q > 0) m.set(bc, (m.get(bc) || 0) + q);
  }
  return [...m].map(([barcode, qty]) => ({ barcode, qty }));
}

// ── 박스의 지금 줄(items)을 원하는 줄(lines)로 만들려면 할 일 ──
//   items:[{ id, barcode, qty }] · lines:[{ barcode, qty }]
//   → { add:[{ barcode, qty }](없는 줄), set:[{ item, qty }](수량이 다른 줄), del:[item](빠질 줄 · 같은 바코드가 또 있으면 뒤엣것) }
//   이미 원하는 상태면 셋 다 비어 있다 — 그래서 몇 번을 다시 해도 결과가 같다
function lineOps(items, lines) {
  const want = new Map(sumLines(lines).map((l) => [l.barcode, l.qty]));
  const add = [], set = [], del = [], kept = new Set();
  for (const item of items || []) {
    const bc = String(item.barcode || '').trim();
    if (!want.has(bc) || kept.has(bc)) { del.push(item); continue; }
    kept.add(bc);
    if ((parseInt(item.qty, 10) || 0) !== want.get(bc)) set.push({ item, qty: want.get(bc) });
  }
  for (const [barcode, qty] of want) if (!kept.has(barcode)) add.push({ barcode, qty });
  return { add, set, del };
}

module.exports = { parseRequest, nextBoxNo, sumLines, lineOps, MAX_CARDS };

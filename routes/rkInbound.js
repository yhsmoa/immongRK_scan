/**
 * CN입고 도메인 — 입고리스트 (엑셀 원본 적재)
 * 구조: rk_cn_shipments (출고코드 헤더) 1 : N rk_cn_shipment_items (아이템)
 * 엑셀 양식은 고정하지 않는다 — 화면(cnInboundUpload.js)에서 시트 · 머리글 · 열을 골라 읽은 행을 받는다. 해석 규칙은 ../cnInboundImport.js
 */
const express = require('express');
const S = require('./rkShared');

const router = express.Router();
const sb = S.supabase;
const CnInboundImport = require('../cnInboundImport');
const VirtualPack = require('../virtualPack');   // virtual_codes 정리(trimCodes/sumCodes/STOCK_KEY) — 모바일 입고 박스 칩 배정용

// 상품명에서 모델코드 추출 (상품명 배지 기준):
// 콤마 있으면 첫 콤마 앞에서, 없으면 전체에서 — 영어+숫자 조합 단어를 뒤에서부터 탐색
function extractModelCode(name) {
  const s = String(name == null ? '' : name);
  const ci = s.indexOf(',');
  const target = ci > 0 ? s.slice(0, ci) : s;
  const words = target.trim().split(/\s+/).filter(Boolean);
  for (let i = words.length - 1; i >= 0; i--) {
    const t = words[i];
    if (/^[A-Za-z0-9]+$/.test(t) && /[A-Za-z]/.test(t) && /\d/.test(t)) return t;
  }
  return null;
}

function toKorean(r) {
  return {
    id: r.id,
    shipmentId: r.shipment_id,
    shipmentCode: r.rk_cn_shipments ? r.rk_cn_shipments.shipment_code : null,
    status: r.rk_cn_shipments ? r.rk_cn_shipments.status : null,
    boxName: r.box_name,
    orderNumber: r.order_number,
    productName: r.product_name,
    quantity: r.quantity,
    barcode: r.barcode,
    note: r.note,
  };
}

// 테이블 전체 조회 — Supabase 는 range 를 안 주면 1000행에서 잘린다.
// ⚠ 잘려도 오류가 아니라 "조용히 일부만" 돌아오기 때문에, 화면에서는 데이터가 사라진 것처럼 보이고
//    계산(배정 합계 등)은 틀린 값으로 진행된다. 전체가 필요한 조회는 반드시 이 함수를 쓸 것.
async function pageAll(table, select, tweak) {
  const all = [];
  let from = 0;
  const size = 1000;
  while (true) {
    // tweak 의 정렬을 먼저 적용하고 id 는 뒤에 붙인다(같은 값일 때 페이지가 흔들리지 않게 하는 보조키).
    let q = sb.from(table).select(select);
    if (tweak) q = tweak(q);
    q = q.order('id', { ascending: true }).range(from, from + size - 1);
    const { data, error } = await q;
    if (error) throw error;
    all.push(...data);
    if (data.length < size) break;
    from += size;
  }
  return all;
}

// 아이템 조회 (헤더 join) — 1000행 우회. shipmentIds 를 주면 그 출고코드의 아이템만 읽는다.
// 입고리스트/입고정리 화면은 선택한 출고코드만 부른다 (전체 6천 행을 매번 읽지 않도록).
async function fetchAllItems(shipmentIds) {
  if (Array.isArray(shipmentIds) && !shipmentIds.length) return [];
  const all = [];
  let from = 0;
  const size = 1000;
  while (true) {
    let q = sb
      .from('rk_cn_shipment_items')
      .select('*, rk_cn_shipments(shipment_code, status)');
    if (Array.isArray(shipmentIds)) q = q.in('shipment_id', shipmentIds);
    const { data, error } = await q.order('id', { ascending: true }).range(from, from + size - 1);
    if (error) throw error;
    all.push(...data);
    if (data.length < size) break;
    from += size;
  }
  return all;
}

// 출고코드 → shipment id 목록 (?shipmentCode=A 또는 ?shipmentCodes=A,B,C)
async function shipmentIdsFromQuery(query) {
  const codes = [];
  if (query.shipmentCode) codes.push(String(query.shipmentCode).trim());
  if (query.shipmentCodes) codes.push(...String(query.shipmentCodes).split(',').map(s => s.trim()));
  const uniq = [...new Set(codes.filter(Boolean))];
  if (!uniq.length) return null; // 코드 지정 없음
  const { data, error } = await sb.from('rk_cn_shipments').select('id').in('shipment_code', uniq);
  if (error) throw error;
  return (data || []).map(s => s.id);
}

// 출고코드 목록 (코드별 요약: 아이템 수) — 아이템 본문은 읽지 않고 코드별 count 만 센다
router.get('/api/inbound/shipments', async (req, res) => {
  try {
    const shipments = await pageAll('rk_cn_shipments', '*',
      q => q.order('created_at', { ascending: false }));
    const counts = await Promise.all(shipments.map(s =>
      sb.from('rk_cn_shipment_items').select('id', { count: 'exact', head: true }).eq('shipment_id', s.id)
        .then(r => { if (r.error) throw r.error; return r.count || 0; })));
    res.json(shipments.map((s, i) => ({
      id: s.id, shipmentCode: s.shipment_code, status: s.status, memo: s.memo,
      itemCount: counts[i], createdAt: s.created_at, updatedAt: s.updated_at,
    })));
  } catch (e) {
    console.error('[rk] inbound/shipments:', e);
    res.status(500).json({ error: '출고코드 목록을 불러오는데 실패했습니다.' });
  }
});

// 입고리스트 아이템 목록 — ?shipmentCode=A 또는 ?shipmentCodes=A,B (지정 없으면 전체: 화면은 쓰지 않음)
router.get('/api/inbound/list', async (req, res) => {
  try {
    const ids = await shipmentIdsFromQuery(req.query);
    const rows = await fetchAllItems(ids);
    rows.sort((a, b) =>
      String(a.box_name || '').localeCompare(String(b.box_name || '')) ||
      String(a.barcode || '').localeCompare(String(b.barcode || '')));
    res.json(rows.map(toKorean));
  } catch (e) {
    console.error('[rk] inbound/list:', e);
    res.status(500).json({ error: '입고리스트를 불러오는데 실패했습니다.' });
  }
});

// 엑셀 업로드 — 화면에서 고른 열로 읽은 행을 저장한다 (출고코드 하나 = 한 번의 업로드, 같은 코드는 덮어쓰기)
//   body: { shipmentCode, items:[{ row, box_name, barcode, quantity, product_name, order_number, pallet }], replace? }
//   이미 있는 출고코드면 409 { needConfirm, counts, token } — 덮어쓰면 그 코드의 출고배정 · 재고정리 기록도 cascade 로 지워지므로
//   건수를 보여 주고 확인받는다. 확인한 화면은 token 을 replace 로 다시 보낸다 (그사이 건수가 바뀌면 다시 409).
//   저장 순서: 새 행 넣기 → 옛 행 지우기. 넣다가 실패하면 넣은 행만 되돌려 기존 데이터가 남는다.
const countBy = async (table, shipmentId) => {
  const { count, error } = await sb.from(table).select('id', { count: 'exact', head: true }).eq('shipment_id', shipmentId);
  if (error) throw error;
  return count || 0;
};
// 저장이 중간에 실패했을 때 — 이번에 넣은 행만 지운다 (새 출고코드면 코드째)
async function undoUpload(shipmentId, existed, oldMaxId) {
  if (oldMaxId) {
    // 옛 행 삭제는 끝났는데 응답만 끊긴 경우가 있다 → 옛 행이 없으면 새 행이 유일한 데이터라 지우지 않는다
    const { data, error } = await sb.from('rk_cn_shipment_items').select('id').eq('shipment_id', shipmentId).lte('id', oldMaxId).limit(1);
    if (error) throw error;
    if (!data.length) return;
  }
  const { error } = existed
    ? await sb.from('rk_cn_shipment_items').delete().eq('shipment_id', shipmentId).gt('id', oldMaxId)
    : await sb.from('rk_cn_shipments').delete().eq('id', shipmentId);
  if (error) throw error;
}
router.post('/api/inbound/upload', async (req, res) => {
  const body = req.body || {};
  const shipmentCode = String(body.shipmentCode || '').trim();
  // 배포 전에 열어 둔 화면은 파일을 그대로 보낸다 (items 없음)
  if (!Array.isArray(body.items)) return res.status(400).json({ error: '업로드 방식이 바뀌었습니다. 페이지를 새로고침한 뒤 다시 올려 주세요.' });
  if (!shipmentCode) return res.status(400).json({ error: '출고코드가 입력되지 않았습니다.' });
  let rows;
  try { rows = CnInboundImport.normalizeItems(body.items); }
  catch (e) { return res.status(400).json({ error: e.message }); }

  try {
    // 1) 이미 있는 출고코드면 함께 지워질 기록을 확인받는다
    const { data: found, error: e0 } = await sb.from('rk_cn_shipments').select('id').eq('shipment_code', shipmentCode).maybeSingle();
    if (e0) throw e0;
    let oldMaxId = 0;
    if (found) {
      const [items, allocs, arranges] = await Promise.all(['rk_cn_shipment_items', 'rk_cn_shipping', 'rk_cn_stock_arranges'].map((t) => countBy(t, found.id)));
      const token = [found.id, items, allocs, arranges].join('-');
      if (items + allocs + arranges > 0 && body.replace !== token) {
        return res.status(409).json({ needConfirm: true, counts: { items, allocs, arranges }, token, error: '이미 있는 출고코드입니다.' });
      }
      const { data: last, error: eLast } = await sb.from('rk_cn_shipment_items').select('id').eq('shipment_id', found.id).order('id', { ascending: false }).limit(1);
      if (eLast) throw eLast;
      oldMaxId = last.length ? last[0].id : 0;
    }

    // 2) 출고코드 헤더 upsert → id 확보
    const { data: sh, error: e1 } = await sb
      .from('rk_cn_shipments')
      .upsert({ shipment_code: shipmentCode }, { onConflict: 'shipment_code' })
      .select('id').single();
    if (e1) throw e1;
    const shipmentId = sh.id;

    // 3) 새 행 넣기 → 옛 행(id <= oldMaxId) 지우기
    try {
      const BATCH = 1000;
      for (let i = 0; i < rows.length; i += BATCH) {
        const { error } = await sb.from('rk_cn_shipment_items').insert(rows.slice(i, i + BATCH).map((r) => ({ ...r, shipment_id: shipmentId, note: null })));
        if (error) throw error;
      }
      if (oldMaxId) {
        const { error } = await sb.from('rk_cn_shipment_items').delete().eq('shipment_id', shipmentId).lte('id', oldMaxId);
        if (error) throw error;
      }
    } catch (e) {
      await undoUpload(shipmentId, !!found, oldMaxId).catch((u) => console.error('[rk] inbound/upload 되돌리기 실패:', shipmentCode, u.message));
      throw e;
    }

    res.json({ message: `업로드 완료 (${rows.length}건)`, count: rows.length, shipmentId });
  } catch (e) {
    console.error('[rk] inbound/upload:', e);
    res.status(500).json({ error: '저장하지 못했습니다: ' + e.message });
  }
});

// 비고 수정 (아이템 id 기준)
router.post('/api/inbound/update-note', async (req, res) => {
  try {
    const { id, note } = req.body;
    if (!id) return res.status(400).json({ error: 'id가 필요합니다.' });
    const { error } = await sb.from('rk_cn_shipment_items').update({ note: note ?? null }).eq('id', id);
    if (error) throw error;
    res.json({ success: true });
  } catch (e) {
    console.error('[rk] inbound/update-note:', e);
    res.status(500).json({ error: '비고 저장 중 오류가 발생했습니다.' });
  }
});

// 아이템 + 배정(alloc)으로 { shipping(출고리스트), stock(남은상품) } 구성
function buildArranged(items, allocs) {
  const byItem = new Map();
  for (const a of allocs) {
    if (!byItem.has(a.shipment_item_id)) byItem.set(a.shipment_item_id, []);
    byItem.get(a.shipment_item_id).push(a);
  }
  const shipping = [], stock = [];
  for (const it of items) {
    const base = {
      출고코드: it.rk_cn_shipments ? it.rk_cn_shipments.shipment_code : null,
      박스명: it.box_name, 중국번호: it.order_number, 상품명: it.product_name, 바코드: it.barcode,
    };
    const total = parseInt(it.quantity) || 0;
    const list = byItem.get(it.id) || [];
    let allocated = 0;
    for (const a of list) {
      shipping.push({ ...base, allocId: a.id, 수량: total, 출고번호: a.order_number, 센터: a.center, 출고개수: a.ship_qty, 출고예정일: a.shipping_date || '', 회차: a.batch_no || 1, preparedAt: a.prepared_at,
        모바일: a.mobile_status || null, 모바일처리자: a.mobile_by || null, 모바일시각: a.mobile_at || null,   // 모바일 입고 찾음/없음 표시 (행 요약)
        모바일박스: a.mobile_boxes || null,   // 박스별 찾음/없음 {박스번호: {status, qty, by, at}} (2026-10-22)
        모바일메모: a.mobile_memo || null, 모바일메모처리자: a.mobile_memo_by || null, 모바일메모시각: a.mobile_memo_at || null });   // 모바일 메모 (2026-10-21)
      allocated += a.ship_qty || 0;
    }
    const leftover = total - allocated;
    if (leftover > 0) stock.push({ ...base, 수량: leftover });
  }
  return { shipping, stock };
}

// 저장된 출고배정 조회 → { shipping, stock }
router.get('/api/inbound/arranged', async (req, res) => {
  try {
    const ids = await shipmentIdsFromQuery(req.query);
    const items = await fetchAllItems(ids);
    const itemIds = items.map(i => i.id);
    // 배정도 이 아이템들 것만 읽는다 (코드 지정 없으면 전체)
    const allocs = ids
      ? await S.chunked(itemIds, 200, (part) => pageAll('rk_cn_shipping', '*', q => q.in('shipment_item_id', part)))
      : (await pageAll('rk_cn_shipping', '*')).filter(a => itemIds.includes(a.shipment_item_id));
    res.json(buildArranged(items, allocs));
  } catch (e) {
    console.error('[rk] inbound/arranged:', e);
    res.status(500).json({ error: '출고배정 조회 중 오류가 발생했습니다: ' + e.message });
  }
});

// ============================================================
// 모바일 입고 (/mobileInbound) — 종이 [인쇄] 대신 폰으로 출고리스트를 한 줄씩 넘기며 [스캔](찾음)/[없음] 표시
//   저장 단위 = rk_cn_shipping 행 (mobile_status/mobile_at/mobile_by). 출고개수·배정·박스는 건드리지 않는다.
//   순서 = 입고정리 기본 정렬(회차 › 출고예정일 › 센터 › 출고번호) 안에서 박스명 › id
// ============================================================
const mobileCmp = (a, b) =>
  ((Number(a.회차) || 0) - (Number(b.회차) || 0))
  || String(a.출고예정일 || '').localeCompare(String(b.출고예정일 || ''), 'ko', { numeric: true })
  || String(a.센터 || '').localeCompare(String(b.센터 || ''), 'ko', { numeric: true })
  || String(a.출고번호 || '').localeCompare(String(b.출고번호 || ''), 'ko', { numeric: true })
  || String(a.박스명 || '').localeCompare(String(b.박스명 || ''), 'ko', { numeric: true })
  || ((a.allocId || 0) - (b.allocId || 0));

// ── 박스별 찾음/없음 (2026-10-22) ──
//   한 행(출고개수 13)이 두 가상 박스(1번 12 · 2번 1)에 걸칠 때, 2번 박스를 담던 사람이 찾음을 누르면 1번 박스 카드에도 "찾음" 으로 보이고
//   준비완료 판정(mobileFoundByKey)도 13개를 찾은 것으로 세던 문제 → 표시를 (행, 박스) 단위로 mobile_boxes 에 기록한다.
//   mobile_boxes = {"<박스번호>": {status:'found'|'missing', qty:그 박스 몫, by, at}} · "0" = 박스 미정 분량(가상 박스에 안 잡힌 행)
//   행 요약(mobile_status/by/at)은 그대로 둔다 — PC 입고정리 ✅/❌ 와 예전 화면이 읽는다:
//     하나라도 없음 → missing · 찾은 몫 합 ≥ 행의 박스 몫 합(shareTotal) → found · 일부만 찾음 → null (입고정리는 🔸 로 박스별 표시)
//   marks 없이 오면(예전 화면) 전처럼 행 전체에 기록하고 mobile_boxes 는 비운다
const M = require('./rkMarks');
const { boxEntries, entryFound, markPatch, marksError, summarizeMarks, loadVirtualBoxes, assignVirtualBoxes, loadAllModeRows } = M;   // 모바일 찾은 수량 기록·가상 박스 배정 공용 (2026-11-02)
// 목록 진행 집계용: 그 박스에서 본 이 행의 입력 — 박스별 기록이 있으면 그 박스 것만, 없으면(예전 기록) 행 요약
//   share = 이 박스에 걸린 몫 → { status: 'found'(다 찾음) | 'missing'(부족) | null(미입력), found: 찾은 수 }  (2026-11-02 숫자 기록)
function boxMark(r, boxNo, share) {
  const e = boxEntries(r.모바일박스);
  if (Object.keys(e).length) {
    const m = e[String(boxNo == null ? 0 : boxNo)];
    if (!m) return { status: null, found: 0 };
    const f = entryFound(m), q = Math.max(0, parseInt(m.qty, 10) || 0);
    return { status: f >= q ? 'found' : 'missing', found: Math.min(f, share) };
  }
  if (!r.모바일) return { status: null, found: 0 };
  return { status: r.모바일, found: r.모바일 === 'found' ? share : 0 };
}
// 목록 집계 공통: 카드 하나를 박스 집계 o 에 더한다 (total 카드 수 · found 다 찾은 카드 · missing 부족 카드 · foundQty / shortQty 개수)
function addMark(o, r, k, q) {
  const m = boxMark(r, k, q);
  if (m.status === 'found') o.found++;
  else if (m.status === 'missing') { o.missing++; o.shortQty += Math.max(0, q - m.found); }
  if (m.status) o.foundQty += m.found;
}

// 바코드별 재고 위치 (rk_stocks, 수량 > 0) — 모바일 카드에서 입고 박스 칩 아래에 작게 보여준다 (2026-10-27)
//   재고정리로 선반에 올린 같은 상품이 어디 있는지 현장에서 바로 보이게. 수량은 배정 예약을 뺀 지금 수량이다.
async function stockLocsByBarcode(barcodes) {
  const out = {};
  const rows = await S.chunked(barcodes, 200, async (part) => {
    const { data, error } = await sb.from('rk_stocks').select('barcode, location, qty').in('barcode', part).gt('qty', 0);
    if (error) throw error;
    return data || [];
  });
  for (const r of rows) {
    const loc = String(r.location || '').trim();
    if (!r.barcode || !loc || loc === '-') continue;
    (out[r.barcode] ||= []).push({ location: loc, qty: parseInt(r.qty, 10) || 0 });
  }
  for (const list of Object.values(out)) list.sort((a, b) => a.location.localeCompare(b.location, 'ko', { numeric: true }));
  return out;
}
// 입고코드 섞임 판정 — 발주서(boxNo 없음)면 가상 박스 전체에 기록된 입고코드가 둘 이상, 박스 라벨로 들어왔으면 그 박스 안에 둘 이상.
//   섞였으면 { codes:[…], boxes:[{ boxNo, codes:[…] }] } (코드가 기록된 박스 전부, 번호 순) · 아니면 null. 코드 기록이 없는 예전 저장분은 알 수 없어 null
function mixedInboundCodes(vbOrder, boxNo) {
  const byBox = (vbOrder && vbOrder.codesByBox) || {};
  const sortCodes = (s) => [...s].sort((a, b) => a.localeCompare(b, 'ko', { numeric: true }));
  const boxes = Object.keys(byBox).map(Number).sort((a, b) => a - b).map((no) => ({ boxNo: no, codes: sortCodes(byBox[no]) }));
  if (!boxes.length) return null;
  const scope = boxNo != null && boxNo !== 0 ? boxes.filter((b) => b.boxNo === boxNo) : boxes;
  const codes = sortCodes(new Set(scope.flatMap((b) => b.codes)));
  return codes.length > 1 ? { codes, boxes } : null;
}

// 출고코드의 **박스** 목록 + 진행 (?shipmentCode=) — 2026-10-15: 발주서 단위 → (발주서, 가상 박스) 단위
//   박스 라벨(발주번호-박스번호)을 박스 단위로 뽑아 박스 단위로 찾으므로 목록도 박스 단위로. 한 발주서에 가상 박스가 여럿이면 줄이 여럿.
//   가상 박스에 안 잡힌 행(출고스캔 전·실제 스캔분)은 그 발주서의 "박스 미정"(boxNo null) 줄로 따로.
//   진행(total/found/missing)은 그 박스 몫의 카드 수 — 한 행이 두 박스에 걸치면 둘 다에 센다 (mobile-list 가 두 박스 모두에서 그 카드를 보여주는 것과 같다)
// 응답: [{ orderNumber, boxNo(null=미정), boxSize, center, shippingDate, batch, total, found, missing, qty(담을 개수), kg(무게, coupang_items.weight 합) }] — 기본 정렬 › 박스번호 순(미정은 그 발주서 끝)
router.get('/api/inbound/mobile-orders', async (req, res) => {
  try {
    const code = String(req.query.shipmentCode || '').trim();
    if (!code) return res.status(400).json({ error: '출고코드가 필요합니다.' });
    const ids = await shipmentIdsFromQuery({ shipmentCode: code });
    if (!ids.length) return res.json([]);
    const allocs = await pageAll('rk_cn_shipping', '*', q => q.in('shipment_id', ids));
    if (!allocs.length) return res.json([]);
    const itemIds = [...new Set(allocs.map(a => a.shipment_item_id))];
    const items = await S.chunked(itemIds, 200, (part) => pageAll('rk_cn_shipment_items', '*, rk_cn_shipments(shipment_code, status)', q => q.in('id', part)));
    const rows = buildArranged(items, allocs).shipping.sort(mobileCmp);
    const byOrder = new Map();   // 발주번호 → 행들 (정렬 순서 유지 = 첫 등장 순)
    for (const r of rows) { const no = String(r.출고번호 || ''); if (!no) continue; if (!byOrder.has(no)) byOrder.set(no, []); byOrder.get(no).push(r); }
    const vb = await loadVirtualBoxes([...byOrder.keys()]);
    // 무게 — coupang_items.weight(g). 없으면 200 g 으로 본다 (가상스캔 계산기의 기본값과 같다)
    const gByBc = new Map();
    const bcs = [...new Set(rows.map(r => r.바코드).filter(Boolean))];
    for (const part of (await S.chunked(bcs, 200, async (p) => { const { data, error } = await sb.from('coupang_items').select('barcode, weight').in('barcode', p); if (error) throw error; return data || []; })))
      if (part.barcode && !gByBc.has(part.barcode) && parseInt(part.weight, 10) > 0) gByBc.set(part.barcode, parseInt(part.weight, 10));
    const kgOf = (bc, qty) => (gByBc.get(bc) || 200) * qty / 1000;
    const list = [];
    for (const [no, ors] of byOrder) {
      const assigned = assignVirtualBoxes(ors, (vb[no] || {}).virtualByBc);
      const byBox = new Map();   // boxNo(0 = 미정) → 집계
      ors.forEach((r, i) => {
        const keys = assigned[i].length ? assigned[i].map(b => b.boxNo) : [0];
        for (const k of keys) {
          if (k && ((vb[no] || {}).shipped || new Set()).has(k)) continue;   // 출고완료 박스는 목록에서 뺀다 (2026-11-02)
          if (!byBox.has(k)) {
            const bx = assigned[i].find(b => b.boxNo === k);
            // codes: 이 박스에 기록된 입고코드들(virtual_codes) · mixed: 둘 이상 = 입고일이 섞인 박스 (목록에 표시, 카드 진입 때 확인 모달)
            const codes = k ? [...((vb[no] || {}).codesByBox || {})[k] || []].sort((a, b) => a.localeCompare(b, 'ko', { numeric: true })) : [];
            byBox.set(k, { orderNumber: no, boxNo: k || null, boxSize: bx ? bx.boxSize || null : null,
              center: r.센터 || '', shippingDate: r.출고예정일 || '', batch: r.회차 || 1, total: 0, found: 0, missing: 0, foundQty: 0, shortQty: 0, qty: 0, kg: 0,
              codes, mixed: codes.length > 1 });
          }
          const o = byBox.get(k);
          // 개수·무게 = 이 박스에 담을 분량 (카드의 출고개수와 같은 값: 박스 몫, 미정은 행의 출고개수)
          const q = k ? (assigned[i].find(b => b.boxNo === k) || {}).virtualQty || 0 : (parseInt(r.출고개수, 10) || 0);
          o.qty += q; o.kg += kgOf(r.바코드, q);
          o.total++;
          addMark(o, r, k, q);   // 박스별 기록이 있으면 그 박스 것만 (2026-10-22) · 찾은 수량 (2026-11-02)
          o.batch = Math.min(o.batch, r.회차 || 1);
        }
      });
      for (const k of [...byBox.keys()].sort((a, b) => ((a === 0) - (b === 0)) || (a - b))) { const o = byBox.get(k); o.kg = Math.round(o.kg * 10) / 10; list.push(o); }
    }
    res.json(list);
  } catch (e) {
    console.error('[rk] inbound/mobile-orders:', e);
    res.status(500).json({ error: '박스 목록 조회 실패: ' + e.message });
  }
});

// 발주서 1건의 출고리스트 행 (?shipmentCode=&orderNumber=) — 카드 순서대로, 이미지·가상 박스 포함
// 응답: { rows:[{ allocId, 회차, 출고코드, 출고번호, 센터, 출고예정일, 박스명, 중국번호, 상품명, 바코드, 출고개수, 모바일, 모바일처리자, 모바일시각, img, boxes:[{boxNo,boxSize,qty,virtualQty}] }] }
router.get('/api/inbound/mobile-list', async (req, res) => {
  try {
    const code = String(req.query.shipmentCode || '').trim();
    const orderNumber = String(req.query.orderNumber || '').trim();
    // boxNo: 박스 라벨("발주번호-박스번호")을 스캔한 경우 — 그 박스에 가상으로 담긴 상품 카드만, 칩도 그 박스만 (2026-10-15)
    //        0 = "박스 미정" (목록의 미정 줄) — 가상 박스에 안 잡힌 행만
    const boxNo = req.query.boxNo != null && String(req.query.boxNo).trim() !== '' ? parseInt(req.query.boxNo, 10) : null;
    if (!code || !orderNumber) return res.status(400).json({ error: '출고코드와 발주번호가 필요합니다.' });
    const ids = await shipmentIdsFromQuery({ shipmentCode: code });
    if (!ids.length) return res.status(404).json({ error: `출고코드 ${code} 를 찾을 수 없습니다.` });
    const allocs = await pageAll('rk_cn_shipping', '*', q => q.in('shipment_id', ids).eq('order_number', orderNumber));
    if (!allocs.length) return res.json({ rows: [] });
    const itemIds = [...new Set(allocs.map(a => a.shipment_item_id))];
    const items = await S.chunked(itemIds, 200, (part) => pageAll('rk_cn_shipment_items', '*, rk_cn_shipments(shipment_code, status)', q => q.in('id', part)));
    const rows = buildArranged(items, allocs).shipping.sort(mobileCmp);
    const barcodes = [...new Set(rows.map(r => r.바코드).filter(Boolean))];
    // 이미지(rk_inventories.img) + 이 발주서의 출고스캔 가상 박스 (가상 박스에 잡힌 상품은 어느 박스에 몇 개인지 카드에 보여준다)
    const [imgRows, vb, stockLocs] = await Promise.all([
      S.chunked(barcodes, 200, async (part) => { const { data, error } = await sb.from('rk_inventories').select('barcode, img').in('barcode', part); if (error) throw error; return data || []; }),
      loadVirtualBoxes([orderNumber]),
      stockLocsByBarcode(barcodes),
    ]);
    const img = {};
    for (const r of imgRows) { const u = String(r.img || '').trim(); if (r.barcode && u && !img[r.barcode]) img[r.barcode] = u; }
    const boxes = (vb[orderNumber] || {}).boxes || [];
    const boxExists = boxNo == null || boxNo === 0 || boxes.some(b => b.box_no === boxNo);
    // 행마다 출고개수만큼 박스를 앞에서부터 차지한다(assignVirtualBoxes). 박스 라벨로 들어왔으면(boxNo) 배정 결과 중 그 박스 몫만 남기고, 몫이 없는 행은 뺀다.
    //   boxNo 0(박스 미정)은 반대로 어느 가상 박스에도 안 잡힌 행만.
    const assigned = assignVirtualBoxes(rows, (vb[orderNumber] || {}).virtualByBc);
    const out = [];
    rows.forEach((r, i) => {
      let mine = assigned[i];
      if (boxNo === 0) { if (mine.length) return; }
      else if (boxNo != null) { mine = mine.filter(b => b.boxNo === boxNo); if (!mine.length) return; }
      // shareTotal: 이 행이 가상 박스들에 잡힌 몫의 합(박스 보기로 걸러내기 전) — 박스별 찾음을 모아 행 요약을 낼 때 쓴다. 박스가 없으면 행의 출고개수
      const shareTotal = assigned[i].length ? assigned[i].reduce((s, b) => s + (b.virtualQty || 0), 0) : (parseInt(r.출고개수, 10) || 0);
      out.push({ ...r, img: img[r.바코드] || null, boxes: mine, shareTotal, 재고위치: stockLocs[r.바코드] || [] });
    });
    // mixed: 입고코드가 둘 이상 섞인 발주서/박스면 { codes, boxes } — 화면이 카드 진입 전에 "입고일자 확인" 모달을 띄운다 (2026-10-15)
    // 출고완료 박스 (2026-11-02): 카드를 주지 않는다 — 나간 박스에 찾음을 적으면 쉽먼트 숫자와 어긋난다
    if (boxNo > 0 && ((vb[orderNumber] || {}).shipped || new Set()).has(boxNo)) return res.json({ rows: [], boxNo, boxExists, shipped: true, mixed: null });
    res.json({ rows: out, boxNo, boxExists, mixed: mixedInboundCodes(vb[orderNumber], boxNo) });
  } catch (e) {
    console.error('[rk] inbound/mobile-list:', e);
    res.status(500).json({ error: '출고리스트 조회 실패: ' + e.message });
  }
});

// 찾음/없음 저장 — body: { allocId, status: 'found' | 'missing' | null, worker }
router.post('/api/inbound/mobile-check', async (req, res) => {
  try {
    const allocId = parseInt(req.body.allocId, 10);
    const status = req.body.status == null || req.body.status === '' ? null : String(req.body.status);
    const worker = String(req.body.worker || '').trim().slice(0, 40);
    if (!Number.isFinite(allocId)) return res.status(400).json({ error: 'allocId 가 필요합니다.' });
    if (status !== null && status !== 'found' && status !== 'missing') return res.status(400).json({ error: 'status 는 found / missing / null 이어야 합니다.' });
    // 찾은 수량(2026-11-02): marks:[{boxNo, qty, found}] — found 가 숫자면 그 수, 없으면 status 로 (예전 화면: found → 몫 전부, missing → 0)
    const mErr = marksError(req.body.marks);
    if (mErr) return res.status(400).json({ error: mErr });
    const writes = !!status || (Array.isArray(req.body.marks) && req.body.marks.some((m) => m && m.found != null && m.found !== ''));
    // 이름 없는 찾음/없음은 받지 않는다 (2026-10-22) — 이름 입력(10-20)이 생기기 전 페이지를 새로고침 없이 계속 쓰는 폰이 이름 없이 저장하고 있었다(처리자 빈 칸 16건).
    //   새 화면은 이름 없이 여기까지 못 오므로, 이 오류는 "옛 페이지가 열려 있다" 는 뜻 → 새로고침 안내
    if (writes && !worker) return res.status(400).json({ error: '작업자 이름이 없습니다. 페이지를 새로고침한 뒤 첫 화면에서 이름을 입력하세요.' });
    // marks: [{boxNo, qty}] = 이번에 표시한 박스(들)의 몫 · shareTotal = 행의 박스 몫 합 → 박스별 기록 + 행 요약 (2026-10-22). 없으면 예전처럼 행 전체
    const { data: cur, error: e0 } = await sb.from('rk_cn_shipping').select('id, mobile_boxes').eq('id', allocId).limit(1);
    if (e0) throw e0;
    if (!cur || !cur.length) return res.status(404).json({ error: '배정 행을 찾을 수 없습니다 (취소됐을 수 있음).' });
    const patch = markPatch(cur[0].mobile_boxes, status, worker, req.body.marks, req.body.shareTotal);
    const { data, error } = await sb.from('rk_cn_shipping').update(patch).eq('id', allocId).select('id, mobile_status, mobile_at, mobile_by, mobile_boxes');
    if (error) throw error;
    if (!data || !data.length) return res.status(404).json({ error: '출고리스트 행을 찾을 수 없습니다 (취소됐을 수 있음).' });
    // 통합 출고리스트(rk_shipping_list) 미러에도 같은 표시 (2026-10-20, 모바일 [전체] 모드와 같은 상태로). 실패해도 위 저장은 그대로 — 판정은 rk_cn_shipping 기준
    { const { error: eM } = await sb.from('rk_shipping_list').update(patch).eq('cn_shipping_id', allocId);
      if (eM) console.error('[rk] inbound/mobile-check 미러 기록 실패(계속):', eM.message); }
    const r = data[0];
    res.json({ ok: true, allocId: r.id, 모바일: r.mobile_status, 모바일처리자: r.mobile_by, 모바일시각: r.mobile_at, 모바일박스: r.mobile_boxes || null });
  } catch (e) {
    console.error('[rk] inbound/mobile-check:', e);
    res.status(500).json({ error: '저장 실패: ' + e.message });
  }
});

// ============================================================
// 모바일 입고 [전체] 모드 (2026-10-20, docs/plan-neworder-virtual.md §7) — 입고코드를 고르지 않고 발주서(박스) 하나의 재고 + 입고 배정을 전부 카드로
//   행 = rk_shipping_list status='출고예정' (재고 + 입고). 입고 행의 찾음/없음은 rk_cn_shipping(원본) 을 읽고 둘 다에 기록,
//   재고 행은 rk_shipping_list 에만. 가상 박스 칩은 virtual_codes 의 '재고' 분량까지 본다 (loadVirtualBoxes includeStock)
// ============================================================
const firstBoxNo = (bxs) => (bxs && bxs.length ? Math.min(...bxs.map((b) => b.boxNo)) : Infinity);

// 재고 카드의 동선 순서 (2026-12-09) — 위치 '101A11' = 랙 줄 101 · A(왼쪽 열)/B(오른쪽 열) · 칸 11
//   A 열을 줄 순서대로 끝까지 돈 뒤 B 열로 넘어간다: 101A11 › 101A12 › 102A12 › … › 101B11 › 102B11
//     (전에는 글자 순이라 101A11 › 101B11 › 102A12 — 줄마다 왼쪽 · 오른쪽을 오갔다)
//   랙 모양이 아닌 위치는 전과 같은 자리: 숫자로 시작('26여름33') · 빈 값 = 랙 앞, 글자로 시작('박스') = 랙 뒤
//   카드를 보여 주는 순서에만 쓴다 — 박스 배정(assignVirtualBoxes)이 읽는 행 순서(loadAllModeRows)는 그대로라, 이미 적은 찾음 기록과 어긋나지 않는다
const RACK_LOC = /^\d+([A-Za-z])/;
const walkKey = (loc) => {
  const text = String(loc == null ? '' : loc).trim();
  const m = RACK_LOC.exec(text);
  return m ? { zone: 1, side: m[1].toUpperCase(), text } : { zone: text === '' || /^\d/.test(text) ? 0 : 2, side: '', text };
};
const walkLocCmp = (a, b) => {
  const x = walkKey(a), y = walkKey(b);
  return (x.zone - y.zone) || x.side.localeCompare(y.side) || x.text.localeCompare(y.text, 'ko', { numeric: true });
};
// [전체] 모드 카드 순서: 박스 번호 › 입고 먼저 › (재고끼리) 동선. 그 밖은 loadAllModeRows 의 순서 그대로 (안정 정렬)
const allCardCmp = (a, b) => {
  const boxA = firstBoxNo(a.boxes), boxB = firstBoxNo(b.boxes);
  if (boxA !== boxB) return boxA - boxB;
  const stockA = a.source === '재고', stockB = b.source === '재고';
  if (stockA !== stockB) return stockA ? 1 : -1;
  return stockA ? walkLocCmp(a.위치, b.위치) : 0;
};

// 목록 — 진행중(DONE 아님) 발주서 중 가상 박스(virtual_qty>0)가 있는 것만, (발주서, 박스) 단위. 모양은 mobile-orders 와 같다
router.get('/api/mobile/all-orders', async (req, res) => {
  try {
    // 왕복을 줄인다 (2026-10-21, 1.7초 → ): 진행중 발주서 헤더를 한 번에(번호 + 센터·입고예정일), 무게는 행 조회의 2단계와 동시에
    const hdrs = await S.pageAll(() => S.notDone(sb.from('rk_orders').select('order_number, logistics_center, arrival_date')).order('id', { ascending: true }));
    const hdr = new Map();
    for (const h of hdrs) if (h.order_number != null && !hdr.has(String(h.order_number))) hdr.set(String(h.order_number), h);
    const active = [...hdr.keys()];
    const vItems = await S.chunked(active, 200, (part) => S.pageAll(() => sb.from('rk_ship_box_items')
      .select('order_number').gt('virtual_qty', 0).in('order_number', part).order('id', { ascending: true })));
    const nos = [...new Set(vItems.map((r) => String(r.order_number)))];
    if (!nos.length) return res.json([]);
    const gByBc = new Map();
    const loadWeights = async (list) => {
      const bcs = [...new Set(list.map((r) => r.barcode).filter(Boolean))];
      for (const part of (await S.chunked(bcs, 200, async (p) => { const { data, error } = await sb.from('coupang_items').select('barcode, weight').in('barcode', p); if (error) throw error; return data || []; })))
        if (part.barcode && !gByBc.has(part.barcode) && parseInt(part.weight, 10) > 0) gByBc.set(part.barcode, parseInt(part.weight, 10));
    };
    const [rows, vb] = await Promise.all([
      loadAllModeRows(nos, loadWeights),
      loadVirtualBoxes(nos, { includeStock: true }),
    ]);
    const kgOf = (bc, qty) => (gByBc.get(bc) || 200) * qty / 1000;
    const byOrder = new Map();
    for (const r of rows) { if (!byOrder.has(r.출고번호)) byOrder.set(r.출고번호, []); byOrder.get(r.출고번호).push(r); }
    const list = [];
    for (const no of nos) {
      const ors = byOrder.get(no) || [];
      const h = hdr.get(no) || {};
      const assigned = assignVirtualBoxes(ors, (vb[no] || {}).virtualByBc);
      const byBox = new Map();
      ors.forEach((r, i) => {
        const keys = assigned[i].length ? assigned[i].map((b) => b.boxNo) : [0];
        for (const k of keys) {
          if (k && ((vb[no] || {}).shipped || new Set()).has(k)) continue;   // 출고완료 박스는 목록에서 뺀다 (2026-11-02)
          if (!byBox.has(k)) {
            const bx = assigned[i].find((b) => b.boxNo === k);
            const codes = k ? [...(((vb[no] || {}).codesByBox || {})[k] || [])].sort((a, b) => a.localeCompare(b, 'ko', { numeric: true })) : [];
            byBox.set(k, { orderNumber: no, boxNo: k || null, boxSize: bx ? bx.boxSize || null : null,
              center: S.str(h.logistics_center) || r.센터 || '', shippingDate: S.dateToYmd(h.arrival_date) || r.출고예정일 || '',
              total: 0, found: 0, missing: 0, foundQty: 0, shortQty: 0, qty: 0, kg: 0, codes, mixed: codes.length > 1, stockQty: 0, inboundQty: 0 });
          }
          const o = byBox.get(k);
          const q = k ? (assigned[i].find((b) => b.boxNo === k) || {}).virtualQty || 0 : r.출고개수;
          o.qty += q; o.kg += kgOf(r.바코드, q); o.total++;
          if (r.source === '재고') o.stockQty += q; else o.inboundQty += q;
          addMark(o, r, k, q);   // 박스별 기록이 있으면 그 박스 것만 (2026-10-22) · 찾은 수량 (2026-11-02)
        }
      });
      for (const k of [...byBox.keys()].sort((a, b) => ((a === 0) - (b === 0)) || (a - b))) { const o = byBox.get(k); o.kg = Math.round(o.kg * 10) / 10; list.push(o); }
    }
    const cmp = (a, b) => String(a || '').localeCompare(String(b || ''), 'ko', { numeric: true });
    list.sort((a, b) => cmp(a.shippingDate, b.shippingDate) || cmp(a.center, b.center) || cmp(a.orderNumber, b.orderNumber)
      || (((a.boxNo == null) - (b.boxNo == null)) || ((a.boxNo || 0) - (b.boxNo || 0))));
    res.json(list);
  } catch (e) {
    console.error('[rk] mobile/all-orders:', e);
    res.status(500).json({ error: '박스 목록 조회 실패: ' + e.message });
  }
});

// 발주서(또는 박스) 1건의 카드 — ?orderNumber=&boxNo= (boxNo 0 = 박스 미정). 응답 모양은 mobile-list 와 같고 행마다 listId·source·위치가 더 있다
router.get('/api/mobile/all-list', async (req, res) => {
  try {
    const orderNumber = String(req.query.orderNumber || '').trim();
    const boxNo = req.query.boxNo != null && String(req.query.boxNo).trim() !== '' ? parseInt(req.query.boxNo, 10) : null;
    if (!orderNumber) return res.status(400).json({ error: '발주번호가 필요합니다.' });
    const [rows, vb] = await Promise.all([loadAllModeRows([orderNumber]), loadVirtualBoxes([orderNumber], { includeStock: true })]);
    if (!rows.length) return res.json({ rows: [], boxNo, boxExists: true, mixed: null });
    const barcodes = [...new Set(rows.map((r) => r.바코드).filter(Boolean))];
    const [imgRows, stockLocs] = await Promise.all([
      S.chunked(barcodes, 200, async (part) => { const { data, error } = await sb.from('rk_inventories').select('barcode, img').in('barcode', part); if (error) throw error; return data || []; }),
      stockLocsByBarcode(barcodes),
    ]);
    const img = {};
    for (const r of imgRows) { const u = String(r.img || '').trim(); if (r.barcode && u && !img[r.barcode]) img[r.barcode] = u; }
    const boxes = (vb[orderNumber] || {}).boxes || [];
    const boxExists = boxNo == null || boxNo === 0 || boxes.some((b) => b.box_no === boxNo);
    const assigned = assignVirtualBoxes(rows, (vb[orderNumber] || {}).virtualByBc);
    const out = [];
    rows.forEach((r, i) => {
      let mine = assigned[i];
      if (boxNo === 0) { if (mine.length) return; }
      else if (boxNo != null) { mine = mine.filter((b) => b.boxNo === boxNo); if (!mine.length) return; }
      const shareTotal = assigned[i].length ? assigned[i].reduce((s, b) => s + (b.virtualQty || 0), 0) : (parseInt(r.출고개수, 10) || 0);
      out.push({ ...r, img: img[r.바코드] || null, boxes: mine, shareTotal, 재고위치: stockLocs[r.바코드] || [] });
    });
    // 박스 번호 순 → 같은 박스 안은 입고 먼저, 재고는 A 열 › B 열 동선 (allCardCmp)
    out.sort(allCardCmp);
    // 출고완료 박스 (2026-11-02): 카드를 주지 않는다 — 나간 박스에 찾음을 적으면 쉽먼트 숫자와 어긋난다
    if (boxNo > 0 && ((vb[orderNumber] || {}).shipped || new Set()).has(boxNo)) return res.json({ rows: [], boxNo, boxExists, shipped: true, mixed: null });
    res.json({ rows: out, boxNo, boxExists, mixed: mixedInboundCodes(vb[orderNumber], boxNo) });
  } catch (e) {
    console.error('[rk] mobile/all-list:', e);
    res.status(500).json({ error: '카드 조회 실패: ' + e.message });
  }
});

// 찾음/없음 저장 ([전체] 모드) — body: { listId, status: 'found'|'missing'|null, worker }
//   입고 행: rk_cn_shipping(원본, 입고정리 '모바일' 열·가상확정 판정이 읽는 곳) 먼저 → rk_shipping_list 미러. 재고 행: rk_shipping_list 만
router.post('/api/mobile/check', async (req, res) => {
  try {
    const listId = parseInt(req.body.listId, 10);
    const status = req.body.status == null || req.body.status === '' ? null : String(req.body.status);
    const worker = String(req.body.worker || '').trim().slice(0, 40);
    if (!Number.isFinite(listId)) return res.status(400).json({ error: 'listId 가 필요합니다.' });
    if (status !== null && status !== 'found' && status !== 'missing') return res.status(400).json({ error: 'status 는 found / missing / null 이어야 합니다.' });
    // 찾은 수량(2026-11-02): marks:[{boxNo, qty, found}] — found 가 숫자면 그 수, 없으면 status 로 (예전 화면: found → 몫 전부, missing → 0)
    const mErr = marksError(req.body.marks);
    if (mErr) return res.status(400).json({ error: mErr });
    const writes = !!status || (Array.isArray(req.body.marks) && req.body.marks.some((m) => m && m.found != null && m.found !== ''));
    // 이름 없는 찾음/없음은 받지 않는다 (2026-10-22) — 이름 입력(10-20)이 생기기 전 페이지를 새로고침 없이 계속 쓰는 폰이 이름 없이 저장하고 있었다(처리자 빈 칸 16건).
    //   새 화면은 이름 없이 여기까지 못 오므로, 이 오류는 "옛 페이지가 열려 있다" 는 뜻 → 새로고침 안내
    if (writes && !worker) return res.status(400).json({ error: '작업자 이름이 없습니다. 페이지를 새로고침한 뒤 첫 화면에서 이름을 입력하세요.' });
    const { data: rs, error: e0 } = await sb.from('rk_shipping_list').select('id, source, cn_shipping_id, mobile_boxes').eq('id', listId).limit(1);
    if (e0) throw e0;
    if (!rs || !rs.length) return res.status(404).json({ error: '출고리스트 행을 찾을 수 없습니다 (취소됐을 수 있음).' });
    const row = rs[0];
    // 박스별 기록(2026-10-22) — 입고 행은 원본(rk_cn_shipping)의 기록을 기준으로 합치고 둘 다에 쓴다, 재고 행은 미러 행 자신
    let curBoxes = row.mobile_boxes;
    if (row.source === '입고' && row.cn_shipping_id) {
      const { data: src, error: eS } = await sb.from('rk_cn_shipping').select('id, mobile_boxes').eq('id', row.cn_shipping_id).limit(1);
      if (eS) throw eS;
      if (!src || !src.length) return res.status(404).json({ error: '입고 배정 원본을 찾을 수 없습니다 (취소됐을 수 있음).' });
      curBoxes = src[0].mobile_boxes;
    }
    const patch = markPatch(curBoxes, status, worker, req.body.marks, req.body.shareTotal);
    if (row.source === '입고' && row.cn_shipping_id) {
      const { error } = await sb.from('rk_cn_shipping').update(patch).eq('id', row.cn_shipping_id);
      if (error) throw error;
    }
    const { error: e1 } = await sb.from('rk_shipping_list').update(patch).eq('id', listId);
    if (e1) throw e1;
    res.json({ ok: true, listId, 모바일: patch.mobile_status, 모바일처리자: patch.mobile_by, 모바일시각: patch.mobile_at, 모바일박스: patch.mobile_boxes });
  } catch (e) {
    console.error('[rk] mobile/check:', e);
    res.status(500).json({ error: '저장 실패: ' + e.message });
  }
});

// 폰 화면의 저장 실패 보고 (2026-10-29) — 화면에서 "저장 실패" 가 났을 때 사유·기기·발주서를 서버 로그에 남긴다 (DB 저장 없음).
//   서버에 안 닿은 실패(네트워크 끊김)는 요청 로그에 안 남아 원인을 알 수 없었다. sendBeacon 으로 오므로 본문은 text/plain 일 수 있다
router.post('/api/mobile/client-log', express.text({ type: '*/*', limit: '4kb' }), (req, res) => {
  try {
    const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
    let j = {}; try { j = JSON.parse(raw); } catch (_) { j = { msg: raw.slice(0, 300) }; }
    const ua = String(req.headers['user-agent'] || '');
    const dev = (ua.match(/\(([^)]*)\)/) || [])[1] || ua.slice(0, 40);
    console.log(`[rk] mobile/client-log ${j.kind || '?'}: ${j.msg || ''} · ${j.order || ''}${j.box != null ? '-' + j.box : ''} · ${j.worker || ''} · online=${j.online} · ${dev.slice(0, 60)}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(200).json({ ok: false });
  }
});

// 메모 저장 (2026-10-21) — 상품을 찾다가 남기는 한 줄 메모. 찾음/없음·출고개수·배정은 그대로.
//   body: { allocId } ([입고] 모드, rk_cn_shipping.id) 또는 { listId } ([전체] 모드, rk_shipping_list.id) + { memo, worker }
//   입고 행은 rk_cn_shipping(원본, 입고정리 PC 표가 읽음) + rk_shipping_list 미러 둘 다, 재고 행은 rk_shipping_list 만. 빈 메모 = 지우기
router.post('/api/mobile/memo', async (req, res) => {
  try {
    const memo = String(req.body.memo == null ? '' : req.body.memo).trim().slice(0, 500);
    const worker = String(req.body.worker || '').trim().slice(0, 40);
    const patch = memo ? { mobile_memo: memo, mobile_memo_at: new Date().toISOString(), mobile_memo_by: worker || null } : { mobile_memo: null, mobile_memo_at: null, mobile_memo_by: null };
    let cnId = null, listId = null;
    if (req.body.listId != null) {
      listId = parseInt(req.body.listId, 10);
      if (!Number.isFinite(listId)) return res.status(400).json({ error: 'listId 가 올바르지 않습니다.' });
      const { data: rs, error } = await sb.from('rk_shipping_list').select('id, source, cn_shipping_id').eq('id', listId).limit(1);
      if (error) throw error;
      if (!rs || !rs.length) return res.status(404).json({ error: '출고리스트 행을 찾을 수 없습니다 (취소됐을 수 있음).' });
      if (rs[0].source === '입고' && rs[0].cn_shipping_id) cnId = rs[0].cn_shipping_id;
    } else {
      cnId = parseInt(req.body.allocId, 10);
      if (!Number.isFinite(cnId)) return res.status(400).json({ error: 'allocId 또는 listId 가 필요합니다.' });
    }
    if (cnId != null) {
      const { data, error } = await sb.from('rk_cn_shipping').update(patch).eq('id', cnId).select('id');
      if (error) throw error;
      if (!data || !data.length) return res.status(404).json({ error: '입고 배정을 찾을 수 없습니다 (취소됐을 수 있음).' });
      const { error: eM } = await sb.from('rk_shipping_list').update(patch).eq('cn_shipping_id', cnId);
      if (eM) console.error('[rk] mobile/memo 미러 기록 실패(계속):', eM.message);
    } else {
      const { error } = await sb.from('rk_shipping_list').update(patch).eq('id', listId);
      if (error) throw error;
    }
    res.json({ ok: true, 모바일메모: patch.mobile_memo, 모바일메모처리자: patch.mobile_memo_by, 모바일메모시각: patch.mobile_memo_at });
  } catch (e) {
    console.error('[rk] mobile/memo:', e);
    res.status(500).json({ error: '메모 저장 실패: ' + e.message });
  }
});

// 박스 크기 변경 (2026-10-20) — 현장에서 가상스캔이 정한 상자(예: 극소)에 다 안 들어가 다른 크기(예: 중)로 바꿔 담았을 때 폰에서 바로 기록.
//   바꾸는 건 rk_ship_boxes.box_size 한 열뿐 — 박스 안 상품 배정·찾음/없음·가상확정 수량은 그대로다 (PC 출고스캔의 크기 변경과 같은 범위).
//   이미 뽑은 박스 라벨(bx_size)은 옛 크기가 되므로 화면이 재출력을 안내한다. 순서정리 도장·라벨출력은 DB 를 다시 읽어 새 크기로 나온다.
//   body: { orderNumber, boxNo, boxSize, worker }  → { ok, orderNumber, boxNo, prevSize, boxSize }
const BOX_SIZES = S.BOX_SIZES;   // 출고스캔(/shipScan) 크기 버튼과 같은 목록 (routes/rkShared.js)
router.post('/api/inbound/mobile-box-size', async (req, res) => {
  try {
    const orderNumber = String(req.body.orderNumber || '').trim();
    const boxNo = parseInt(req.body.boxNo, 10);
    const boxSize = String(req.body.boxSize || '').trim();
    const worker = String(req.body.worker || '').trim().slice(0, 40);
    if (!orderNumber || !Number.isFinite(boxNo) || boxNo <= 0) return res.status(400).json({ error: '발주번호와 박스번호가 필요합니다.' });
    if (!BOX_SIZES.includes(boxSize)) return res.status(400).json({ error: `박스 크기는 ${BOX_SIZES.join('/')} 중 하나여야 합니다.` });
    // 처리완료(DONE) 발주서도 막지 않는다 — 모바일 입고의 찾음/없음 저장(mobile-check)과 같은 기준. 목록(mobile-orders)이 DONE 발주서의 박스도 주므로 현장에서 막히면 안 된다
    const { data: boxes, error: e1 } = await sb.from('rk_ship_boxes').select('id, box_size').eq('order_number', orderNumber).eq('box_no', boxNo).order('id', { ascending: true }).limit(1);
    if (e1) throw e1;
    if (!boxes || !boxes.length) return res.status(404).json({ error: `발주서 ${orderNumber} 에 📦${boxNo} 박스가 없습니다.` });
    const prevSize = String(boxes[0].box_size || '').trim();
    if (prevSize !== boxSize) {
      const { error: e2 } = await sb.from('rk_ship_boxes').update({ box_size: boxSize, ...((await M.hasLabelCol()) ? { label_printed_at: null } : {}) }).eq('id', boxes[0].id);   // 크기가 바뀌면 라벨 다시 출력 (기록 지움)
      if (e2) throw e2;
      console.log(`[rk] inbound/mobile-box-size: ${orderNumber}-${boxNo} ${prevSize || '(없음)'} → ${boxSize} (${worker || '작업자 미입력'})`);
    }
    res.json({ ok: true, orderNumber, boxNo, prevSize, boxSize, changed: prevSize !== boxSize });
  } catch (e) {
    console.error('[rk] inbound/mobile-box-size:', e);
    res.status(500).json({ error: '박스 크기 변경 실패: ' + e.message });
  }
});

// 다음 박스 번호 미리보기 (2026-10-27) — [박스 이동] 화면이 "145530590-4 로 생성" 을 미리 보여준다. 분할 라우트와 같은 규칙(그 발주서의 최대 + 1)
//   2026-11-09: [박스 이동 › 기존박스] 후보 목록도 같이 준다 — boxes: [{ boxNo, boxSize, qty(담긴 합), virtualQty(가상 합), shipped(출고완료) }]
router.get('/api/inbound/mobile-box-next', async (req, res) => {
  try {
    const orderNumber = String(req.query.orderNumber || '').trim();
    if (!orderNumber) return res.status(400).json({ error: '발주번호가 필요합니다.' });
    const hasShipped = await M.hasShippedCol();
    const { data, error } = await sb.from('rk_ship_boxes').select('id, box_no, box_size, origin' + (hasShipped ? ', shipped_at' : '')).eq('order_number', orderNumber).order('box_no', { ascending: true });
    if (error) throw error;
    const nextBoxNo = Math.max(0, ...(data || []).map(b => parseInt(b.box_no, 10) || 0)) + 1;
    const sum = new Map();   // box_id → { qty, vq }
    const ids = (data || []).map(b => b.id);
    if (ids.length) {
      const its = await S.pageAll(() => sb.from('rk_ship_box_items').select('id, box_id, qty, virtual_qty').in('box_id', ids).order('id', { ascending: true }));
      for (const it of its) { const s = sum.get(it.box_id) || { qty: 0, vq: 0 }; s.qty += parseInt(it.qty, 10) || 0; s.vq += parseInt(it.virtual_qty, 10) || 0; sum.set(it.box_id, s); }
    }
    // 위해 박스는 옮길 대상이 아니다 (번호는 nextBoxNo 에서 비켜 간다)
    const boxes = (data || []).filter(b => !b.origin).map(b => { const s = sum.get(b.id) || { qty: 0, vq: 0 }; return { boxNo: b.box_no, boxSize: b.box_size || '', qty: s.qty, virtualQty: s.vq, shipped: !!(hasShipped && b.shipped_at) }; });
    res.json({ orderNumber, nextBoxNo, boxes });
  } catch (e) {
    console.error('[rk] inbound/mobile-box-next:', e);
    res.status(500).json({ error: '다음 박스 번호 조회 실패: ' + e.message });
  }
});

// 박스 이동 뒤 박스별 찾음/없음 기록 정리 (2026-10-27) — 옮긴 몫의 기록이 원래 박스에 남아 있으면 행 요약(찾음 판정)이 틀어진다.
//   cards: [{ listId, allocId, keep, shareTotal }] — keep = 원래 박스에 남는 이 행의 몫. 0 이면 원래 박스 기록을 지우고, 남으면 그 수량으로 줄인다.
//   새 박스에는 기록을 만들지 않는다(아직 안 담음). 입고 행은 원본(rk_cn_shipping) 기준으로 계산해 미러(rk_shipping_list)에도 같이 쓴다.
//   박스 이동 자체는 이미 끝났으므로 여기서 실패해도 이동은 되돌리지 않고, 실패 건수만 돌려준다.
//   2026-11-09 to = { boxNo, add } (기존박스로 옮기기): 옮겨 간 박스에 이 행의 기록이 이미 있으면 몫(qty)을 add 만큼 늘린다 —
//     화면은 기록의 qty 를 몫으로 읽으므로, 늘리지 않으면 아직 찾을 게 남았는데 "찾음" 으로 보인다. 기록이 없으면 만들지 않는다(아직 안 담음)
async function adjustMovedMarks(fromBoxNo, cards, to) {
  let failed = 0;
  const key = String(fromBoxNo);
  const toKey = to && to.boxNo > 0 && to.add > 0 ? String(to.boxNo) : null;
  for (const c of (Array.isArray(cards) ? cards : [])) {
    try {
      const allocId = parseInt(c && c.allocId, 10), listId = parseInt(c && c.listId, 10);
      const keep = Math.max(0, parseInt(c && c.keep, 10) || 0);
      let cur = null;
      if (Number.isFinite(allocId)) {
        const { data, error } = await sb.from('rk_cn_shipping').select('mobile_boxes').eq('id', allocId).limit(1);
        if (error) throw error; cur = data && data[0] ? data[0].mobile_boxes : null;
      } else if (Number.isFinite(listId)) {
        const { data, error } = await sb.from('rk_shipping_list').select('mobile_boxes').eq('id', listId).limit(1);
        if (error) throw error; cur = data && data[0] ? data[0].mobile_boxes : null;
      } else continue;
      const boxes = { ...boxEntries(cur) };
      const hasTo = !!(toKey && boxes[toKey]);
      if (!boxes[key] && !hasTo) continue;   // 두 박스 다 기록이 없으면 손댈 것 없음
      if (boxes[key]) { if (keep > 0) { const f = Math.min(entryFound(boxes[key]), keep); boxes[key] = { ...boxes[key], qty: keep, found: f, status: f >= keep ? 'found' : 'missing' }; } else delete boxes[key]; }
      if (hasTo) { const q = Math.max(0, parseInt(boxes[toKey].qty, 10) || 0) + to.add, f = entryFound(boxes[toKey]); boxes[toKey] = { ...boxes[toKey], qty: q, found: f, status: f >= q ? 'found' : 'missing' }; }
      const patch = summarizeMarks(boxes, c && c.shareTotal);
      if (Number.isFinite(allocId)) {
        const { error } = await sb.from('rk_cn_shipping').update(patch).eq('id', allocId); if (error) throw error;
        const { error: eM } = await sb.from('rk_shipping_list').update(patch).eq('cn_shipping_id', allocId); if (eM) throw eM;
      } else {
        const { error } = await sb.from('rk_shipping_list').update(patch).eq('id', listId); if (error) throw error;
      }
    } catch (e) {
      failed++;
      console.error('[rk] 박스 이동 후 찾음 기록 정리 실패(계속):', e.message);
    }
  }
  return failed;
}
const trimMovedMarks = (fromBoxNo, cards) => adjustMovedMarks(fromBoxNo, cards, null);   // 새박스 나눔(split) — 옮겨 간 박스는 새 박스라 기록이 없다

// 박스 추가하기 (2026-10-22) — 대2로 바꿔도 다 안 들어갈 때, 지금 보는 카드부터 (화면 순서로) 마지막 카드까지의 몫을 **새 가상 박스**로 옮긴다.
//   카드 순서는 서버 정렬(mobileCmp · [전체]는 박스번호 › 동선)이라 접속할 때마다 같으므로 "이 카드부터 끝까지" 가 뜻이 있다.
//   화면이 카드마다 (바코드, 출고코드, 그 박스 몫 virtualQty) 를 모아 보내면, 원래 박스(rk_ship_box_items)에서 그만큼 빼고 새 박스(box_no = 최대+1)에 같은 양을 넣는다.
//   · 빼는 순서는 카드 배정(assignVirtualBoxes)과 같다 — 그 출고코드로 기록된 가상 분량(virtual_codes[code]) 먼저, 그다음 코드 미기록 분량.
//     그래서 옮기고 나서 다시 읽어도 앞 카드들은 전처럼 원래 박스, 옮긴 카드들은 새 박스로 배정된다.
//   · 새 박스에는 옮긴 전부를 그 카드의 출고코드로 기록한다(virtual_codes = {code: n}) — 미기록 분량으로 두면 다른 코드 카드가 먼저 집어갈 수 있다.
//   · qty 도 같이 줄인다(qty - virtual_qty = 이미 실제 스캔한 개수는 그대로). 옮긴 뒤 0 이 되는 행은 지운다.
//   · 상품의 찾음/없음(rk_cn_shipping.mobile_*)과 출고개수는 안 건드린다. 원래 박스의 가상확정은 가상 합이 달라져 자동으로 풀린다(라벨 재출력 안내).
//   · 트랜잭션이 없어 새 박스·아이템을 먼저 넣고 원래 박스를 줄인다. 중간에 실패하면 새 박스를 지워 되돌린다(cascade 로 아이템도).
//   body: { orderNumber, fromBoxNo, boxSize, worker, moves:[{ barcode, code, qty }], expectBoxNo?, cards?:[{ listId, allocId, keep, shareTotal }] }
//     → { ok, orderNumber, fromBoxNo, newBoxNo, boxSize, movedQty, movedItems, markFailed }
//   2026-10-27 [박스 이동]: 지금 카드는 일부(입력한 개수)만 남기고 나머지를 옮길 수 있다 — moves 의 수량이 그만큼 줄어서 올 뿐 규칙은 같다.
//     expectBoxNo 가 오면 실제 새 번호와 같을 때만 만든다(409). cards 가 오면 옮긴 몫의 박스별 찾음 기록을 정리한다(trimMovedMarks)
router.post('/api/inbound/mobile-box-split', async (req, res) => {
  try {
    const orderNumber = String(req.body.orderNumber || '').trim();
    const fromBoxNo = parseInt(req.body.fromBoxNo, 10);
    const boxSize = String(req.body.boxSize || '').trim();
    const worker = String(req.body.worker || '').trim().slice(0, 40);
    if (!orderNumber || !Number.isFinite(fromBoxNo) || fromBoxNo <= 0) return res.status(400).json({ error: '발주번호와 박스번호가 필요합니다.' });
    if (!BOX_SIZES.includes(boxSize)) return res.status(400).json({ error: `박스 크기는 ${BOX_SIZES.join('/')} 중 하나여야 합니다.` });
    // 옮길 몫 — (바코드, 출고코드) 로 합친다. 출고코드가 없는 카드(예전 저장분)는 code null = 미기록 분량에서만 뺀다
    const moves = new Map();
    for (const m of (Array.isArray(req.body.moves) ? req.body.moves : [])) {
      const barcode = String((m && m.barcode) || '').trim(); const q = parseInt(m && m.qty, 10);
      const code = m && m.code != null && String(m.code).trim() !== '' ? String(m.code).trim() : null;
      if (!barcode || !Number.isFinite(q) || q <= 0) continue;
      const k = `${barcode}|${code == null ? '' : code}`;
      const cur = moves.get(k) || { barcode, code, qty: 0 }; cur.qty += q; moves.set(k, cur);
    }
    if (!moves.size) return res.status(400).json({ error: '새 박스로 옮길 상품이 없습니다.' });

    const { data: boxes, error: e1 } = await sb.from('rk_ship_boxes').select('id, box_no, box_size, origin').eq('order_number', orderNumber).order('box_no', { ascending: true });
    if (e1) throw e1;
    const from = (boxes || []).find(b => b.box_no === fromBoxNo);
    if (!from) return res.status(404).json({ error: `발주서 ${orderNumber} 에 📦${fromBoxNo} 박스가 없습니다.` });
    if (from.origin) return res.status(409).json({ error: `📦${fromBoxNo} 는 🇨🇳 위해 박스입니다.` });
    const { data: items, error: e2 } = await sb.from('rk_ship_box_items').select('id, barcode, product_name, qty, virtual_qty, virtual_codes').eq('box_id', from.id).order('id', { ascending: true });
    if (e2) throw e2;

    // 원래 박스에서 빼기 (메모리) — 부족하면 화면이 오래된 것이므로 아무것도 바꾸지 않고 돌려보낸다
    const stale = () => res.status(409).json({ error: `📦${fromBoxNo} 의 내용이 화면과 다릅니다. 새로고침 후 다시 시도하세요.` });
    const work = new Map();   // item.id → { item, qty, vq, codes }
    for (const it of (items || [])) {
      const vq = Math.max(0, parseInt(it.virtual_qty, 10) || 0);
      work.set(it.id, { item: it, qty: Math.max(0, parseInt(it.qty, 10) || 0), vq, codes: VirtualPack.trimCodes(it.virtual_codes, vq) || {} });
    }
    const newItems = new Map();   // barcode → { barcode, product_name, qty, codes }
    for (const mv of moves.values()) {
      let need = mv.qty;
      for (const w of work.values()) {
        if (need <= 0) break;
        if (w.item.barcode !== mv.barcode) continue;
        let take = 0;
        if (mv.code != null && (w.codes[mv.code] || 0) > 0) { const t = Math.min(need, w.codes[mv.code]); w.codes[mv.code] -= t; if (!w.codes[mv.code]) delete w.codes[mv.code]; take += t; }
        const free = Math.max(0, w.vq - VirtualPack.sumCodes(w.codes) - take);
        if (need - take > 0 && free > 0) take += Math.min(need - take, free);
        if (!take) continue;
        w.vq -= take; w.qty -= take; need -= take;
        const n = newItems.get(mv.barcode) || { barcode: mv.barcode, product_name: w.item.product_name || null, qty: 0, codes: null };
        n.qty += take; n.codes = VirtualPack.addCode(n.codes, mv.code, take); newItems.set(mv.barcode, n);
      }
      if (need > 0) return stale();
    }

    // 새 박스 + 아이템 넣기
    const newBoxNo = Math.max(0, ...(boxes || []).map(b => parseInt(b.box_no, 10) || 0)) + 1;
    // 화면이 미리 보여준 번호와 다르면(그사이 다른 폰이 박스를 추가) 만들지 않고 돌려보낸다 — "📦4 로 넘어갑니다" 라고 해 놓고 📦5 가 생기지 않게 (2026-10-27)
    const expect = parseInt(req.body.expectBoxNo, 10);
    if (Number.isFinite(expect) && expect !== newBoxNo) return res.status(409).json({ error: `그사이 박스가 추가되어 새 박스 번호가 📦${newBoxNo} 로 바뀌었습니다. 다시 확인해 주세요.`, nextBoxNo: newBoxNo });
    const { data: nb, error: e3 } = await sb.from('rk_ship_boxes').insert({ order_number: orderNumber, box_no: newBoxNo, box_size: boxSize, is_virtual: true }).select('id').single();
    if (e3) throw e3;
    try {
      const ins = [...newItems.values()].map(n => ({ box_id: nb.id, order_number: orderNumber, barcode: n.barcode, product_name: n.product_name, qty: n.qty, virtual_qty: n.qty, virtual_codes: VirtualPack.trimCodes(n.codes, n.qty) }));
      const { error: e4 } = await sb.from('rk_ship_box_items').insert(ins);
      if (e4) throw e4;
      // 원래 박스 줄이기
      for (const w of work.values()) {
        const it = w.item;
        if (w.qty === (parseInt(it.qty, 10) || 0) && w.vq === (parseInt(it.virtual_qty, 10) || 0)) continue;
        if (w.qty <= 0) { const { error } = await sb.from('rk_ship_box_items').delete().eq('id', it.id); if (error) throw error; continue; }
        const { error } = await sb.from('rk_ship_box_items').update({ qty: w.qty, virtual_qty: w.vq, virtual_codes: VirtualPack.trimCodes(w.codes, w.vq), updated_at: new Date().toISOString() }).eq('id', it.id);
        if (error) throw error;
      }
      // 원래 박스에 가상 분량이 하나도 안 남으면 가상 표시·확정 해제 (ship-scan/save 와 같은 규칙)
      if (![...work.values()].some(w => w.vq > 0)) {
        const { error } = await sb.from('rk_ship_boxes').update({ is_virtual: false, virtual_confirmed_qty: 0, virtual_confirmed_at: null }).eq('id', from.id);
        if (error) throw error;
      }
    } catch (err) {
      await sb.from('rk_ship_boxes').delete().eq('id', nb.id);   // 되돌리기 (아이템은 cascade)
      throw err;
    }
    const movedQty = [...newItems.values()].reduce((s, n) => s + n.qty, 0);
    const markFailed = await trimMovedMarks(fromBoxNo, req.body.cards);
    console.log(`[rk] inbound/mobile-box-split: ${orderNumber}-${fromBoxNo} → 새 📦${newBoxNo}(${boxSize}) ${movedQty}개 · ${newItems.size}종 (${worker || '작업자 미입력'})${markFailed ? ` · 찾음 기록 정리 실패 ${markFailed}건` : ''}`);
    // 원래 박스는 내용이 바뀌어 라벨을 다시 뽑아야 한다 — 출력 기록을 지운다 (실패해도 이동은 끝난 것)
    try { if (await M.hasLabelCol()) await sb.from('rk_ship_boxes').update({ label_printed_at: null }).eq('order_number', orderNumber).eq('box_no', fromBoxNo); } catch (e) { console.error('[rk] 박스 나눔 뒤 라벨 기록 지우기 실패(계속):', e.message); }
    res.json({ ok: true, orderNumber, fromBoxNo, newBoxNo, boxSize, movedQty, movedItems: newItems.size, markFailed });
  } catch (e) {
    console.error('[rk] inbound/mobile-box-split:', e);
    res.status(500).json({ error: '박스 추가 실패: ' + e.message });
  }
});

// 기존 박스로 옮기기 (2026-11-09) — [박스 이동 › 기존박스]. 지금 카드 상품만, 입력한 개수만 같은 발주서의 다른(출고 안 된) 박스로 옮긴다.
//   빼는 순서는 split 과 같다 — 그 출고코드로 기록된 가상 분량 먼저, 그다음 코드 미기록 분량. 부족하면 화면이 오래된 것(409).
//   받는 박스: 같은 바코드 줄이 있으면 qty·virtual_qty 를 늘리고 virtual_codes 에 그 코드로 더한다, 없으면 새 줄. 가상 분량이 생기므로 is_virtual = true.
//   트랜잭션이 없어 받는 박스를 먼저 쓰고 원래 박스를 줄인다. 중간에 실패하면 받는 박스를 되돌린다(넣은 줄 삭제 / 예전 값 복원).
//   찾음 기록: 원래 박스 몫은 keep 으로 줄이고, 받는 박스에 이 행 기록이 있으면 몫을 늘린다(adjustMovedMarks). 두 박스 라벨 출력 기록을 지운다.
//   body: { orderNumber, fromBoxNo, toBoxNo, worker, barcode, code, qty, card:{ listId, allocId, keep, shareTotal } }
//     → { ok, orderNumber, fromBoxNo, toBoxNo, boxSize, movedQty, markFailed }
router.post('/api/inbound/mobile-box-move', async (req, res) => {
  try {
    const orderNumber = String(req.body.orderNumber || '').trim();
    const fromBoxNo = parseInt(req.body.fromBoxNo, 10), toBoxNo = parseInt(req.body.toBoxNo, 10);
    const worker = String(req.body.worker || '').trim().slice(0, 40);
    const barcode = String(req.body.barcode || '').trim();
    const code = req.body.code != null && String(req.body.code).trim() !== '' ? String(req.body.code).trim() : null;
    const n = Number(req.body.qty);
    if (!orderNumber || !Number.isFinite(fromBoxNo) || fromBoxNo <= 0 || !Number.isFinite(toBoxNo) || toBoxNo <= 0) return res.status(400).json({ error: '발주번호와 박스번호가 필요합니다.' });
    if (fromBoxNo === toBoxNo) return res.status(400).json({ error: '같은 박스로는 옮길 수 없습니다.' });
    if (!barcode) return res.status(400).json({ error: '바코드가 필요합니다.' });
    if (!Number.isInteger(n) || n < 1) return res.status(400).json({ error: '옮길 개수는 1 이상의 정수여야 합니다.' });

    const { data: boxes, error: e1 } = await sb.from('rk_ship_boxes').select('id, box_no, box_size, is_virtual, origin' + ((await M.hasShippedCol()) ? ', shipped_at' : '')).eq('order_number', orderNumber).order('box_no', { ascending: true });
    if (e1) throw e1;
    const from = (boxes || []).find(b => b.box_no === fromBoxNo), to = (boxes || []).find(b => b.box_no === toBoxNo);
    if (!from) return res.status(404).json({ error: `발주서 ${orderNumber} 에 📦${fromBoxNo} 박스가 없습니다.` });
    if (!to) return res.status(404).json({ error: `발주서 ${orderNumber} 에 📦${toBoxNo} 박스가 없습니다.` });
    if (to.shipped_at) return res.status(409).json({ error: `📦${toBoxNo} 는 출고완료된 박스입니다.` });
    if (from.origin || to.origin) return res.status(409).json({ error: `🇨🇳 위해 박스와는 상품을 주고받을 수 없습니다.` });
    const [{ data: items, error: e2 }, { data: toItems, error: e3 }] = await Promise.all([
      sb.from('rk_ship_box_items').select('id, barcode, product_name, qty, virtual_qty, virtual_codes').eq('box_id', from.id).order('id', { ascending: true }),
      sb.from('rk_ship_box_items').select('id, barcode, qty, virtual_qty, virtual_codes').eq('box_id', to.id).eq('barcode', barcode).order('id', { ascending: true }).limit(1),
    ]);
    if (e2) throw e2;
    if (e3) throw e3;

    // 원래 박스에서 빼기 (메모리) — split 과 같은 순서. 부족하면 아무것도 바꾸지 않고 돌려보낸다
    const work = [];   // { item, qty, vq, codes }
    for (const it of (items || [])) {
      const vq = Math.max(0, parseInt(it.virtual_qty, 10) || 0);
      work.push({ item: it, qty: Math.max(0, parseInt(it.qty, 10) || 0), vq, codes: VirtualPack.trimCodes(it.virtual_codes, vq) || {} });
    }
    let need = n, movedCodes = null, productName = null;
    for (const w of work) {
      if (need <= 0) break;
      if (w.item.barcode !== barcode) continue;
      let take = 0;
      if (code != null && (w.codes[code] || 0) > 0) { const t = Math.min(need, w.codes[code]); w.codes[code] -= t; if (!w.codes[code]) delete w.codes[code]; take += t; }
      const free = Math.max(0, w.vq - VirtualPack.sumCodes(w.codes) - take);
      if (need - take > 0 && free > 0) take += Math.min(need - take, free);
      if (!take) continue;
      w.vq -= take; w.qty -= take; need -= take;
      if (productName == null) productName = w.item.product_name || null;
      movedCodes = VirtualPack.addCode(movedCodes, code, take);
    }
    if (need > 0) return res.status(409).json({ error: `📦${fromBoxNo} 의 내용이 화면과 다릅니다. 새로고침 후 다시 시도하세요.` });

    // 받는 박스 먼저 — 같은 바코드 줄이 있으면 늘리고, 없으면 새 줄
    const now = new Date().toISOString();
    const old = toItems && toItems[0] ? toItems[0] : null;
    const wasVirtual = !!to.is_virtual;
    let insertedId = null;
    const undoTarget = async () => {   // 받는 박스 되돌리기 (실패해도 원래 오류를 던진다)
      try {
        if (insertedId != null) await sb.from('rk_ship_box_items').delete().eq('id', insertedId);
        else if (old) await sb.from('rk_ship_box_items').update({ qty: old.qty, virtual_qty: old.virtual_qty, virtual_codes: old.virtual_codes }).eq('id', old.id);
        if (!wasVirtual) await sb.from('rk_ship_boxes').update({ is_virtual: false }).eq('id', to.id);
      } catch (e) { console.error('[rk] 박스 이동 되돌리기 실패:', e.message); }
    };
    if (old) {
      const oq = Math.max(0, parseInt(old.qty, 10) || 0), ovq = Math.max(0, parseInt(old.virtual_qty, 10) || 0);
      const nvq = ovq + n;
      const { error } = await sb.from('rk_ship_box_items').update({ qty: oq + n, virtual_qty: nvq, virtual_codes: VirtualPack.trimCodes(VirtualPack.addCode(VirtualPack.trimCodes(old.virtual_codes, ovq), code, n), nvq), updated_at: now }).eq('id', old.id);
      if (error) throw error;
    } else {
      const { data: ins, error } = await sb.from('rk_ship_box_items').insert({ box_id: to.id, order_number: orderNumber, barcode, product_name: productName, qty: n, virtual_qty: n, virtual_codes: VirtualPack.trimCodes(movedCodes, n) }).select('id').single();
      if (error) throw error;
      insertedId = ins.id;
    }
    try {
      if (!wasVirtual) { const { error } = await sb.from('rk_ship_boxes').update({ is_virtual: true }).eq('id', to.id); if (error) throw error; }   // 가상 분량이 생겼다 (rkShipScan 저장 규칙)
      // 원래 박스 줄이기
      for (const w of work) {
        const it = w.item;
        if (w.qty === (parseInt(it.qty, 10) || 0) && w.vq === (parseInt(it.virtual_qty, 10) || 0)) continue;
        if (w.qty <= 0) { const { error } = await sb.from('rk_ship_box_items').delete().eq('id', it.id); if (error) throw error; continue; }
        const { error } = await sb.from('rk_ship_box_items').update({ qty: w.qty, virtual_qty: w.vq, virtual_codes: VirtualPack.trimCodes(w.codes, w.vq), updated_at: now }).eq('id', it.id);
        if (error) throw error;
      }
    } catch (err) {
      await undoTarget();
      throw err;
    }
    // 원래 박스에 가상 분량이 하나도 안 남으면 가상 표시·확정 해제 (split 과 같은 규칙). 이동은 끝났으므로 실패해도 되돌리지 않는다
    if (!work.some(w => w.vq > 0)) {
      const { error } = await sb.from('rk_ship_boxes').update({ is_virtual: false, virtual_confirmed_qty: 0, virtual_confirmed_at: null }).eq('id', from.id);
      if (error) console.error('[rk] 박스 이동 뒤 가상 표시 해제 실패(계속):', error.message);
    }
    const markFailed = await adjustMovedMarks(fromBoxNo, req.body.card ? [req.body.card] : [], { boxNo: toBoxNo, add: n });
    console.log(`[rk] inbound/mobile-box-move: ${orderNumber}-${fromBoxNo} → 📦${toBoxNo} ${barcode} ${n}개 (${worker || '작업자 미입력'})${markFailed ? ` · 찾음 기록 정리 실패 ${markFailed}건` : ''}`);
    // 두 박스 모두 내용이 바뀌어 라벨을 다시 뽑아야 한다 — 출력 기록을 지운다 (실패해도 이동은 끝난 것)
    try { if (await M.hasLabelCol()) await sb.from('rk_ship_boxes').update({ label_printed_at: null }).in('id', [from.id, to.id]); } catch (e) { console.error('[rk] 박스 이동 뒤 라벨 기록 지우기 실패(계속):', e.message); }
    res.json({ ok: true, orderNumber, fromBoxNo, toBoxNo, boxSize: to.box_size || '', movedQty: n, markFailed });
  } catch (e) {
    console.error('[rk] inbound/mobile-box-move:', e);
    res.status(500).json({ error: '박스 이동 실패: ' + e.message });
  }
});

// 출고배정 취소(삭제) — rk_cn_shipping 삭제 + rk_shipping_list 미러 정리.
// 남은상품은 아이템수량-배정합계로 매번 계산되므로 삭제하면 자동 복원됨.
//   입고정리 배정 삭제(아래 라우트) 와 신규 발주서 가상버전 [배정 취소](rkAllocate.js) 가 같이 쓴다. ids = rk_cn_shipping.id 정수 배열
async function deleteInboundAllocs(ids) {
  const { error: eMirror } = await sb.from('rk_shipping_list').delete().in('cn_shipping_id', ids);
  if (eMirror) console.error('[rk] shipping_list 미러 삭제 실패(계속 진행):', eMirror.message);
  const { data, error } = await sb.from('rk_cn_shipping').delete().in('id', ids).select('id');
  if (error) throw error;
  return { ok: true, deleted: data ? data.length : 0 };
}
router.deleteInboundAllocs = deleteInboundAllocs;
router.post('/api/inbound/shipping/delete', async (req, res) => {
  try {
    const ids = (Array.isArray(req.body.allocIds) ? req.body.allocIds : []).map(v => parseInt(v, 10)).filter(Number.isFinite);
    if (!ids.length) return res.status(400).json({ error: '취소할 항목이 없습니다.' });
    res.json(await deleteInboundAllocs(ids));
  } catch (e) {
    console.error('[rk] inbound/shipping/delete:', e);
    res.status(500).json({ error: '출고배정 취소 중 오류가 발생했습니다: ' + e.message });
  }
});

// 출고준비: 선택 발주서 기준으로 "남은 수량만" 증분 배정 → 새 회차(batch)로 rk_cn_shipping 저장
// 기존 배정은 보존(잠금). 회차는 출고코드별 max+1. 남은상품 = 아이템수량 - 배정합계(전 회차).
router.post('/api/inbound/prepare', async (req, res) => {
  try {
    const shipmentCode = (req.body.shipmentCode || '').trim();
    const orderNumbers = Array.isArray(req.body.orderNumbers) ? req.body.orderNumbers : null;

    // 대상 아이템 (출고코드가 있으면 그 코드 것만 읽는다)
    const items = await fetchAllItems(shipmentCode ? await shipmentIdsFromQuery({ shipmentCode }) : null);
    const targetItemIds = new Set(items.map(i => i.id));

    // 전체 배정 로드 — 1000행에서 잘리면 기존 배정을 못 보고 중복 배정된다
    const allAllocs = await pageAll('rk_cn_shipping', '*');

    // 발주 가용량 계산용: 바코드→(발주→이미 배정된 합계)  (전 출고코드/전 회차 통합)
    const consumedMap = new Map();
    for (const a of (allAllocs || [])) {
      if (!consumedMap.has(a.barcode)) consumedMap.set(a.barcode, new Map());
      const m = consumedMap.get(a.barcode);
      m.set(a.order_number, (m.get(a.order_number) || 0) + (a.ship_qty || 0));
    }

    // 대상 아이템의 기존 배정 → 아이템별 배정합계(남은수량 계산) + 출고코드별 최대 회차
    const existingForTarget = (allAllocs || []).filter(a => targetItemIds.has(a.shipment_item_id));
    // 재고확정(rk_cn_stock_arranges) 분량 — 재고정리에서 선반(rk_stocks)으로 올린 만큼은 입고 남은 수량에서 뺀다 (2026-10-20, D5).
    //   재고정리 화면의 남은상품(원본 − 출고 − 재고원장)과 같은 공식. 빼지 않으면 그 분량이 입고분으로 또 배정되고 재고에서도 배정될 수 있었다.
    //   이미 저장된 배정은 건드리지 않는다. 재고확정이 없는 아이템은 결과가 예전과 같다.
    const arrangedRows = targetItemIds.size > 2000
      ? (await pageAll('rk_cn_stock_arranges', 'shipment_item_id, qty')).filter(a => targetItemIds.has(a.shipment_item_id))   // 코드 지정 없이 전체 — 원장 통째로 몇 페이지
      : await S.chunked([...targetItemIds], 200, (part) => pageAll('rk_cn_stock_arranges', 'shipment_item_id, qty', q => q.in('shipment_item_id', part)));
    const arrangedByItem = new Map();
    for (const a of arrangedRows) arrangedByItem.set(a.shipment_item_id, (arrangedByItem.get(a.shipment_item_id) || 0) + (parseInt(a.qty, 10) || 0));
    const allocatedByItem = new Map();
    const maxBatchByShipment = new Map();
    for (const a of existingForTarget) {
      allocatedByItem.set(a.shipment_item_id, (allocatedByItem.get(a.shipment_item_id) || 0) + (a.ship_qty || 0));
      maxBatchByShipment.set(a.shipment_id, Math.max(maxBatchByShipment.get(a.shipment_id) || 0, a.batch_no || 0));
    }

    // 발주서 (선택된 것만)
    let orders = await S.listOrdersFull('rk_orders', 'rk_order_items', { excludeDone: true });
    if (orderNumbers && orderNumbers.length) orders = orders.filter(o => orderNumbers.includes(o.발주번호));

    const barcodesInItems = new Set(items.map(i => i.barcode).filter(Boolean));
    // 스캔·재고예약은 "선택된 진행중 발주서"의 것만 필요하다 → 발주번호로 좁혀 조회.
    // (예전엔 바코드로 조회해 처리완료 발주서 행까지 읽었고, 정렬 없는 range 페이징이라 1000행을 넘으면
    //  페이지 사이에 행이 빠지거나 겹칠 수 있었다. pageAll + id 정렬로 안정화.)
    const targetOrderNos = [...new Set(orders.map(o => String(o.발주번호 || '')).filter(Boolean))];
    const sumByOrderBc = (rows) => {
      const m = new Map();   // `${order_number}|${barcode}` -> qty 합
      for (const r of rows) {
        if (!r.order_number || !r.barcode) continue;
        const k = `${r.order_number}|${r.barcode}`;
        m.set(k, (m.get(k) || 0) + (parseInt(r.qty) || 0));
      }
      return m;
    };

    // 스캔수량 = 출고스캔(rk_ship_box_items)의 발주번호+바코드별 합 (scanned_qty 미사용)
    // 재고건·위해 창고 출고예정 예약 = rk_shipping_list(source='재고'|'위해', status='출고예정')의 발주번호+바코드별 합.
    //   입고분(source='입고')은 rk_cn_shipping 의 미러이므로 consumedMap 과 중복되어 여기서는 제외한다.
    //   위해분을 빼면 그만큼 입고가 또 배정된다 (2026-11-18 와우출고).
    const [scanRows, stockRows] = await Promise.all([
      S.chunked(targetOrderNos, 200, (nos) => S.pageAll(() => sb.from('rk_ship_box_items')
        .select('order_number, barcode, qty').in('order_number', nos).order('id', { ascending: true }))),
      S.chunked(targetOrderNos, 200, (nos) => S.pageAll(() => sb.from('rk_shipping_list')
        .select('order_number, barcode, qty').in('source', ['재고', '위해']).eq('status', '출고예정')
        .in('order_number', nos).order('id', { ascending: true }))),
    ]);
    const shipScanByOrderBc = sumByOrderBc(scanRows);
    const stockReservedByOrderBc = sumByOrderBc(stockRows);

    const orderProductMap = new Map(); // barcode -> [{order, availableQuantity}]
    for (const order of orders) {
      for (const p of (order.상품정보 || [])) {
        if (!p.상품바코드 || p.박스정보) continue;
        if (!barcodesInItems.has(p.상품바코드)) continue;
        const 스캔 = shipScanByOrderBc.get(`${order.발주번호}|${p.상품바코드}`) || 0;
        const consumed = consumedMap.has(p.상품바코드) && consumedMap.get(p.상품바코드).has(order.발주번호)
          ? consumedMap.get(p.상품바코드).get(order.발주번호) : 0;
        const 재고예약 = stockReservedByOrderBc.get(`${order.발주번호}|${p.상품바코드}`) || 0;
        // 소진량 = max(예약합, 출고스캔)  ※ 더하지 않는다.
        //   예약(입고 배정 + 재고 출고예정)된 물건이 출고스캔으로 박스에 담기면 같은 물건이 예약·스캔 양쪽에
        //   잡힌다(예약 상태가 스캔 후에도 '출고예정'으로 남음). 둘을 더하면 이중 차감돼, 아직 필요한 발주에
        //   남은상품이 배정되지 않았다. (예: 확정 27 · 입고배정 18 · 스캔 18 → 예전 27-18-18=-9, 지금 27-18=9)
        //   스캔이 예약보다 많으면 예약 밖에서 추가로 담긴 것이므로 스캔을 소진량으로 본다.
        //   입고1/입고2 는 미차감(입고1==스캔 이중차감 이력).
        const 예약 = consumed + 재고예약;
        const avail = (parseInt(p.확정수량) || 0) - Math.max(예약, 스캔);
        if (avail > 0) {
          if (!orderProductMap.has(p.상품바코드)) orderProductMap.set(p.상품바코드, []);
          orderProductMap.get(p.상품바코드).push({
            order: { 발주번호: order.발주번호, 물류센터: order.물류센터, 입고예정일: order.입고예정일 },
            availableQuantity: avail,
          });
        }
      }
    }

    // 증분 배정 (아이템의 남은 수량만, 새 회차 부여)
    const runAt = new Date().toISOString();
    const nextBatch = new Map(); // shipment_id -> 이번 run의 회차
    const allocRows = [];
    for (const it of items) {
      const total = parseInt(it.quantity) || 0;
      let remaining = total - (allocatedByItem.get(it.id) || 0) - (arrangedByItem.get(it.id) || 0);
      if (remaining <= 0) continue;
      const entries = (orderProductMap.get(it.barcode) || []).slice()
        .sort((a, b) => String(a.order.입고예정일 || '').localeCompare(String(b.order.입고예정일 || '')));
      for (const entry of entries) {
        if (remaining <= 0) break;
        const assign = Math.min(remaining, entry.availableQuantity);
        if (assign > 0) {
          if (!nextBatch.has(it.shipment_id)) nextBatch.set(it.shipment_id, (maxBatchByShipment.get(it.shipment_id) || 0) + 1);
          allocRows.push({
            shipment_item_id: it.id, shipment_id: it.shipment_id, barcode: it.barcode,
            order_number: entry.order.발주번호, center: entry.order.물류센터, ship_qty: assign,
            shipping_date: entry.order.입고예정일 || '', batch_no: nextBatch.get(it.shipment_id), prepared_at: runAt,
          });
          entry.availableQuantity -= assign;
          remaining -= assign;
        }
      }
    }

    // 저장 (기존 유지 + 신규 추가)
    const insertedIds = [];
    if (allocRows.length) {
      const BATCH = 1000;
      for (let i = 0; i < allocRows.length; i += BATCH) {
        const { data, error } = await sb.from('rk_cn_shipping').insert(allocRows.slice(i, i + BATCH)).select('id');
        if (error) throw error;
        insertedIds.push(...(data || []).map(d => d.id));
      }
    }

    // rk_shipping_list 미러링 (통합 출고리스트, source='입고') — 비파괴: 실패해도 기존 동작 유지
    if (allocRows.length) {
      try {
        const nameByItem = new Map(items.map(i => [i.id, i.product_name]));
        const mirror = allocRows.map((r, idx) => ({
          source: '입고', status: '출고예정',
          barcode: r.barcode, product_name: nameByItem.get(r.shipment_item_id) || null,
          order_number: r.order_number, center: r.center, shipping_date: r.shipping_date || null,
          qty: r.ship_qty,
          shipment_id: r.shipment_id, shipment_item_id: r.shipment_item_id,
          cn_shipping_id: insertedIds[idx] || null, batch_no: r.batch_no, prepared_at: r.prepared_at,
        }));
        const BATCH = 1000;
        for (let i = 0; i < mirror.length; i += BATCH) {
          const { error } = await sb.from('rk_shipping_list').insert(mirror.slice(i, i + BATCH));
          if (error) throw error;
        }
      } catch (mirrorErr) {
        console.error('[rk] shipping_list 미러링 실패(출고준비는 정상 처리됨):', mirrorErr.message);
      }
    }

    const newBatch = allocRows.length ? Math.max(...allocRows.map(r => r.batch_no)) : null;
    const result = buildArranged(items, existingForTarget.concat(allocRows));
    res.json({ ...result, saved: allocRows.length, batch: newBatch });
  } catch (e) {
    console.error('[rk] inbound/prepare:', e);
    res.status(500).json({ error: '출고준비 처리 중 오류가 발생했습니다: ' + e.message });
  }
});

// 바코드 → 위치 후보 목록: rk_stocks(재고 위치)만 참조
async function locationCandidatesByBarcode(barcodes) {
  const map = new Map(); // barcode -> Set(location)
  if (!barcodes.length) return map;
  const add = (bc, loc) => {
    if (!bc || loc == null) return;
    const l = String(loc).trim();
    if (!l || l === '-') return;
    if (!map.has(bc)) map.set(bc, new Set());
    map.get(bc).add(l);
  };
  const BATCH = 200;
  for (let i = 0; i < barcodes.length; i += BATCH) {
    const chunk = barcodes.slice(i, i + BATCH);
    const { data: st, error: e1 } = await sb.from('rk_stocks').select('barcode, location').in('barcode', chunk);
    if (e1) throw e1;
    for (const x of (st || [])) add(x.barcode, x.location);
  }
  const out = new Map();
  for (const [bc, set] of map) out.set(bc, [...set]);
  return out;
}

// 재고정리 조회 — 완료 원장(done) + 남은상품(pending, 계산: 원본 − 출고 − 재고원장)
router.get('/api/inbound/stock-arranges', async (req, res) => {
  try {
    // 남은 수량 계산에는 id·quantity 만 있으면 된다 → 전 코드를 가볍게 읽고(2열),
    // 남은 수량이 있는 아이템만 본문(상품명·바코드·출고코드)을 다시 읽는다. 결과는 전체를 읽던 때와 같다.
    const [light, shipping, arr] = await Promise.all([
      pageAll('rk_cn_shipment_items', 'id, quantity'),
      pageAll('rk_cn_shipping', 'shipment_item_id, ship_qty'),
      pageAll('rk_cn_stock_arranges',
        '*, rk_cn_shipments(shipment_code), rk_cn_shipment_items(box_name, order_number, product_name)'),
    ]);

    const shipByItem = new Map();
    for (const a of (shipping || [])) shipByItem.set(a.shipment_item_id, (shipByItem.get(a.shipment_item_id) || 0) + (a.ship_qty || 0));
    const arrByItem = new Map();
    for (const a of (arr || [])) arrByItem.set(a.shipment_item_id, (arrByItem.get(a.shipment_item_id) || 0) + (a.qty || 0));

    // 남은상품(대기) = 원본 − 출고 − 재고원장
    const remainingById = new Map();
    for (const it of light) {
      const remaining = (parseInt(it.quantity) || 0) - (shipByItem.get(it.id) || 0) - (arrByItem.get(it.id) || 0);
      if (remaining > 0) remainingById.set(it.id, remaining);
    }
    const items = (await S.chunked([...remainingById.keys()], 200, (part) =>
      pageAll('rk_cn_shipment_items', '*, rk_cn_shipments(shipment_code, status)', q => q.in('id', part))))
      .sort((a, b) => a.id - b.id);   // 이전과 같은 id 순

    const pending = [];
    const barcodes = new Set();
    for (const it of items) {
      const remaining = remainingById.get(it.id);
      if (remaining > 0) {
        pending.push({
          itemId: it.id,
          출고코드: it.rk_cn_shipments ? it.rk_cn_shipments.shipment_code : null,
          박스명: it.box_name, 중국번호: it.order_number, 상품명: it.product_name, 바코드: it.barcode, 남은: remaining,
        });
        if (it.barcode) barcodes.add(it.barcode);
      }
    }
    const candMap = await locationCandidatesByBarcode([...barcodes]);
    pending.forEach(p => p.위치후보 = candMap.get(p.바코드) || []);

    // 완료 원장(done)
    const done = (arr || []).map(a => ({
      id: a.id,
      출고코드: a.rk_cn_shipments ? a.rk_cn_shipments.shipment_code : null,
      박스명: a.rk_cn_shipment_items ? a.rk_cn_shipment_items.box_name : null,
      중국번호: a.rk_cn_shipment_items ? a.rk_cn_shipment_items.order_number : null,
      상품명: a.rk_cn_shipment_items ? a.rk_cn_shipment_items.product_name : null,
      바코드: a.barcode, 수량: a.qty, 위치: a.location,
    }));

    res.json({ pending, done });
  } catch (e) {
    console.error('[rk] inbound/stock-arranges:', e);
    res.status(500).json({ error: '재고정리 조회 중 오류가 발생했습니다: ' + e.message });
  }
});

// 처리완료: 대기 배치를 재고 원장에 기록 + rk_stocks 합산.
// ⚠️ 임시: 재고조사 병행을 위해 '남은 수량 초과' 검증을 일시 해제(사용자 요청, 당분간).
//    초과 입력분도 그대로 원장 기록 + rk_stocks 합산됨. 재고조사 종료 후 초과 검증 복원 필요.
router.post('/api/inbound/stock-complete', async (req, res) => {
  try {
    const reqItems = Array.isArray(req.body.items) ? req.body.items : [];
    if (!reqItems.length) return res.status(400).json({ error: '처리할 항목이 없습니다.' });
    for (const it of reqItems) {
      if (!it.location || !String(it.location).trim()) return res.status(400).json({ error: '위치가 선택되지 않은 항목이 있습니다.' });
      if (!(parseInt(it.qty) > 0)) return res.status(400).json({ error: '수량이 올바르지 않은 항목이 있습니다.' });
    }

    // 아이템 존재 확인 — 요청된 id만 조회 (전체 로드 대신)
    const reqIds = [...new Set(reqItems.map(i => i.shipment_item_id))];
    const { data: items, error: eI } = await sb.from('rk_cn_shipment_items')
      .select('id, shipment_id, barcode').in('id', reqIds);
    if (eI) throw eI;
    const itemById = new Map((items || []).map(i => [i.id, i]));
    for (const it of reqItems) {
      if (!itemById.get(it.shipment_item_id)) return res.status(400).json({ error: '아이템을 찾을 수 없습니다.' });
    }

    // 1) 재고 원장 배치 insert + (바코드|위치)별 증분 합산
    const ledgerRows = [];
    const deltaByKey = new Map();   // `${barcode}|${location}` -> 합산 수량
    const nameByBarcode = new Map(); // 바코드 → 요청 상품명(재고정리 화면값, inventories 미조회 시 fallback)
    for (const it of reqItems) {
      const item = itemById.get(it.shipment_item_id);
      const barcode = String(it.barcode || item.barcode || '').trim();
      const location = String(it.location).trim();
      const qty = parseInt(it.qty);
      ledgerRows.push({ shipment_id: item.shipment_id, shipment_item_id: it.shipment_item_id, barcode, location, qty });
      const k = `${barcode}|${location}`;
      deltaByKey.set(k, (deltaByKey.get(k) || 0) + qty);
      const pn = String(it.productName || '').trim();
      if (pn && !nameByBarcode.has(barcode)) nameByBarcode.set(barcode, pn);
    }
    const BATCH = 500;
    for (let i = 0; i < ledgerRows.length; i += BATCH) {
      const { error } = await sb.from('rk_cn_stock_arranges').insert(ledgerRows.slice(i, i + BATCH));
      if (error) throw error;
    }

    // 2) 기존 재고를 한 번에 조회 → 조합별로만 update/insert
    const barcodes = [...new Set(ledgerRows.map(r => r.barcode))];
    const existing = [];
    for (let i = 0; i < barcodes.length; i += 200) {
      const { data, error } = await sb.from('rk_stocks').select('id, barcode, location, qty').in('barcode', barcodes.slice(i, i + 200));
      if (error) throw error;
      existing.push(...(data || []));
    }
    const stockByKey = new Map(existing.map(s => [`${s.barcode}|${String(s.location || '').trim()}`, s]));

    // 신규 행에 쓸 상품정보(sku/name)도 한 번에 조회
    const newKeys = [...deltaByKey.keys()].filter(k => !stockByKey.has(k));
    const invByBarcode = new Map();
    if (newKeys.length) {
      const newBcs = [...new Set(newKeys.map(k => k.split('|')[0]))];
      for (let i = 0; i < newBcs.length; i += 200) {
        const { data } = await sb.from('rk_inventories').select('barcode, sku_id, name').in('barcode', newBcs.slice(i, i + 200));
        for (const v of (data || [])) if (!invByBarcode.has(v.barcode)) invByBarcode.set(v.barcode, v);
      }
    }

    const insertStocks = [];
    for (const [k, add] of deltaByKey) {
      const cur = stockByKey.get(k);
      if (cur) {
        const { error } = await sb.from('rk_stocks').update({ qty: (parseInt(cur.qty) || 0) + add }).eq('id', cur.id);
        if (error) throw error;
      } else {
        const [barcode, location] = k.split('|');
        const inv = invByBarcode.get(barcode);
        // 상품마스터(rk_inventories)에 없으면 재고정리 화면의 상품명을 그대로 사용
        const itemName = (inv && inv.name) ? inv.name : (nameByBarcode.get(barcode) || null);
        insertStocks.push({ barcode, location, qty: add, sku_id: inv ? inv.sku_id : null, item_name: itemName });
      }
    }
    for (let i = 0; i < insertStocks.length; i += BATCH) {
      const { error } = await sb.from('rk_stocks').insert(insertStocks.slice(i, i + BATCH));
      if (error) throw error;
    }

    res.json({ message: `처리완료 (${reqItems.length}건)`, done: reqItems.length });
  } catch (e) {
    console.error('[rk] inbound/stock-complete:', e);
    res.status(500).json({ error: '처리완료 중 오류가 발생했습니다: ' + e.message });
  }
});

// 완료 취소(삭제): 원장 행 삭제 + rk_stocks 차감 (undo)
router.post('/api/inbound/stock-arrange-delete', async (req, res) => {
  try {
    const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
    if (!ids.length) return res.status(400).json({ error: '삭제할 항목이 없습니다.' });
    const { data: rows, error: eF } = await sb.from('rk_cn_stock_arranges').select('*').in('id', ids);
    if (eF) throw eF;
    for (const r of (rows || [])) {
      if (r.barcode && r.location) {
        const { data: ex } = await sb.from('rk_stocks').select('id, qty').eq('barcode', r.barcode).eq('location', r.location).limit(1);
        if (ex && ex.length) {
          const newQty = Math.max(0, (parseInt(ex[0].qty) || 0) - (r.qty || 0));
          await sb.from('rk_stocks').update({ qty: newQty }).eq('id', ex[0].id);
        }
      }
    }
    const { error } = await sb.from('rk_cn_stock_arranges').delete().in('id', ids);
    if (error) throw error;
    res.json({ message: `${ids.length}건 취소되었습니다.`, deleted: ids.length });
  } catch (e) {
    console.error('[rk] inbound/stock-arrange-delete:', e);
    res.status(500).json({ error: '취소 중 오류가 발생했습니다: ' + e.message });
  }
});

// 출고코드 단위 삭제 (헤더 삭제 → 아이템 cascade)
router.delete('/api/inbound/delete/:shipmentCode', async (req, res) => {
  try {
    const { error } = await sb.from('rk_cn_shipments').delete().eq('shipment_code', req.params.shipmentCode);
    if (error) throw error;
    res.json({ message: '삭제되었습니다.' });
  } catch (e) {
    console.error('[rk] inbound/delete:', e);
    res.status(500).json({ error: '삭제 중 오류가 발생했습니다.' });
  }
});

// 바코드 업데이트: 입고 상품명 → 모델코드 추출 → rk_inventories 상품명 '포함' 검색 → 바코드 매칭
// body: { items:[{id, productName}] }  → { matched:[{id, barcode, code}], unmatched }
router.post('/api/inbound/match-barcodes', async (req, res) => {
  try {
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!items.length) return res.json({ matched: [], unmatched: 0 });

    // 상품마스터 전체 로드 (name, barcode)
    const inv = [];
    let from = 0; const size = 1000;
    while (true) {
      const { data, error } = await sb.from('rk_inventories').select('name, barcode').range(from, from + size - 1);
      if (error) throw error;
      inv.push(...(data || []));
      if (!data || data.length < size) break;
      from += size;
    }
    const invValid = inv.filter((x) => x.barcode);

    // 모델코드 인덱스: 상품마스터 상품명의 모델코드(대문자) → 후보들
    const idx = new Map();
    for (const x of invValid) {
      const c = extractModelCode(x.name);
      if (!c) continue;
      const k = c.toUpperCase();
      if (!idx.has(k)) idx.set(k, []);
      idx.get(k).push({ name: String(x.name || ''), barcode: x.barcode });
    }

    const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '').toLowerCase();
    const pickBest = (cands, productName) => {
      const pn = String(productName || '').trim();
      const npn = norm(pn);
      let m = cands.find((c) => c.name.trim() === pn); if (m) return m.barcode;      // 정확 일치
      m = cands.find((c) => norm(c.name) === npn); if (m) return m.barcode;           // 공백무시 일치
      m = cands.find((c) => norm(c.name).includes(npn) || npn.includes(norm(c.name))); if (m) return m.barcode; // 포함
      return cands[0].barcode;                                                         // 그 외 첫 후보
    };

    const matched = [];
    let unmatched = 0;
    for (const it of items) {
      const code = extractModelCode(it.productName);
      if (!code) { unmatched++; continue; }
      const cu = code.toUpperCase();
      let cands = idx.get(cu);
      // 인덱스에 없으면 '포함' 검색 fallback (상품명 문자열에 코드가 들어있는 것)
      if (!cands || !cands.length) {
        cands = invValid.filter((x) => String(x.name || '').toUpperCase().includes(cu))
          .map((x) => ({ name: String(x.name || ''), barcode: x.barcode }));
      }
      if (!cands.length) { unmatched++; continue; }
      const barcode = pickBest(cands, it.productName);
      if (barcode) matched.push({ id: it.id, barcode, code }); else unmatched++;
    }
    res.json({ matched, unmatched });
  } catch (e) {
    console.error('[rk] inbound/match-barcodes:', e);
    res.status(500).json({ error: '바코드 매칭 중 오류가 발생했습니다: ' + e.message });
  }
});

// 입고 아이템 배치 저장 (바코드 업데이트 등). body: { items:[{id, barcode?, note?}] }
router.post('/api/inbound/batch-update-items', async (req, res) => {
  try {
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!items.length) return res.json({ updated: 0 });
    let updated = 0, skipped = 0;
    const CONC = 40;
    for (let i = 0; i < items.length; i += CONC) {
      const chunk = items.slice(i, i + CONC);
      const results = await Promise.all(chunk.map((it) => {
        const patch = {};
        if (it.barcode !== undefined) patch.barcode = it.barcode;
        if (it.note !== undefined) patch.note = it.note;
        if (!it.id || !Object.keys(patch).length) return Promise.resolve('skip');
        return sb.from('rk_cn_shipment_items').update(patch).eq('id', it.id)
          .then((r) => (r.error ? 'err' : 'ok')).catch(() => 'err');
      }));
      updated += results.filter((x) => x === 'ok').length;
      skipped += results.filter((x) => x === 'err').length;
    }
    res.json({ updated, skipped });
  } catch (e) {
    console.error('[rk] inbound/batch-update-items:', e);
    res.status(500).json({ error: '저장 중 오류가 발생했습니다: ' + e.message });
  }
});

module.exports = router;

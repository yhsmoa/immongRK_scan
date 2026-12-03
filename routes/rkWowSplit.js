/**
 * 와우출고 박스 나누기 — 중국 모바일(1688-invoice /m/wow [박스 나누기])의 요청을 받아 새 위해 박스를 만든다 (docs/plan-wow.md §11)
 *
 * 왜 로켓이 만드나: 박스 번호는 발주서 안에서 한국 박스와 같이 쓴다 → 번호는 로켓 DB(rk_ship_boxes)가 정한다.
 *   1688-invoice 는 "이 박스의 이 카드들을 새 박스로" 만 보내고, 새 번호 · 두 DB 를 맞추는 일은 여기서 한다.
 *
 * 순서 (발주서별로 줄 세운 안에서 — Wow.wowOrder)
 *   0) 그 발주서에 안 끝난 나눔이 있으면 먼저 끝낸다
 *   1) 로켓 쪽 확인 — 출고 전 위해 박스 · 서류(rk_ship_docs) 없음. 새 번호 = 발주서의 박스 번호 최대 + 1
 *   2) 구매 DB 에 나눔 기록 (ft_wow_box_split_begin) — 아직 아무것도 안 바뀐다
 *   3) 로켓에 그 번호의 빈 위해 박스 (번호 선점 — 그사이 한국 박스가 그 번호를 썼으면 거절 · Wow.reserveBox)
 *   4) 구매 DB 를 나눈다 (ft_wow_box_split_commit — 전부 되거나 전부 안 된다)
 *   5) 로켓 박스 줄을 그 결과대로 쓰고 기록을 끝낸다 (Wow.finishSplit)
 *   어디서 끊겨도 기록이 "안 끝남" 으로 남아 다음 밀어주기 · 끌어오기 · 나누기가 이어서 끝낸다 (routes/rkWow.js resolveSplits).
 *     4 가 거절이면 3 의 빈 박스를 지우고 기록을 닫는다. 4 의 응답만 잃었으면 기록을 닫으면서 결과를 알아낸다.
 *
 * 부르는 쪽은 로그인한 사람이 아니라 1688-invoice 서버다 — routes/rkAuth.js 가 공유 열쇠(x-service-key)로 확인한다.
 *
 *   POST /api/wow/box-split
 *     body { userId, orderNumber, fromBoxNo, boxSize, worker?, cards:[{ product_id, location_id|null, plan_qty, move_qty }] }
 *     → 200 { ok, orderNumber, fromBoxNo, newBoxNo, boxSize, movedQty, synced }   synced=false: 나눔은 됐고 로켓 박스는 곧 맞춰진다
 *     → 400 · 409 { code:'WOW_…', error }   거절 — 아무것도 바뀌지 않았다
 *     → 502 { code:'WOW_CONN', error }      구매 DB 연결 실패 — 됐는지 모른다 (화면을 새로고침해 확인)
 */
const express = require('express');
const S = require('./rkShared');
const W = require('./rkWeihai');
const Wow = require('./rkWow');
const WowSplit = require('../wowSplit');

const router = express.Router();
const sb = S.supabase;

// 거절 — 구매 DB 거절(Wow.wowError)과 같은 모양이라 응답을 한 곳에서 만든다
const reject = (code) => Object.assign(new Error(Wow.WOW_MSG[code] || code), { wow: { code, list: [] } });

// ── 못 끝낸 나눔 닫기 → 그 나눔의 기록 (실패하면 null — 기록이 남아 다음 밀어주기 · 끌어오기가 닫는다) ──
async function closeSplit(no, sp) {
  try {
    return await Wow.finishSplit(no, sp);
  } catch (e) {
    console.error('[rk] wow/box-split 기록 닫기 실패(다음 끌어오기가 이어서 한다):', no, e.message);
    return null;
  }
}

// ── 줄 세운 안 ──
async function splitLocked(q, push) {
  const no = q.orderNumber;
  let newBoxNo = null;
  const done = (synced) => ({ orderNumber: no, fromBoxNo: q.fromBoxNo, newBoxNo, boxSize: q.boxSize, movedQty: q.moveQty, synced });

  // ── 0) 앞선 나눔 마무리 ──
  await Wow.resolveSplits(no);

  // ── 1) 로켓 쪽 확인 ──
  const o = (await Wow.loadRocket([no])).get(no);
  const from = o.boxes.find((b) => b.box_no === q.fromBoxNo);   // o.boxes = 위해 박스만
  if (!from) throw reject('WOW_BOX_NOT_FOUND');
  if (from.shipped_at) throw reject('WOW_BOX_ALREADY_PICKED');
  const { data: docs, error: eD } = await sb.from('rk_ship_docs').select('id').eq('order_number', no).eq('box_no', q.fromBoxNo).limit(1);
  if (eD) throw eD;
  if (docs && docs.length) throw reject('WOW_SPLIT_DOCS');
  const expect = WowSplit.sumLines(o.items.filter((it) => it.box_id === from.id));
  if (!expect.length) throw reject('WOW_SPLIT_STALE');
  const all = await S.pageAll(() => sb.from('rk_ship_boxes').select('id, box_no').eq('order_number', no).order('id', { ascending: true }));
  newBoxNo = WowSplit.nextBoxNo(all.map((b) => b.box_no));

  // ── 2) 나눔 기록 ──
  const begin = async () => (await Wow.splitRpc('ft_wow_box_split_begin', {
    p_user_id: q.userId, p_order_number: no, p_from_box_no: q.fromBoxNo, p_new_box_no: newBoxNo, p_box_size: q.boxSize, p_operator_name: q.worker || null,
  })).split_id;
  let splitId;
  try {
    splitId = await begin();
  } catch (e) {
    if (!e.wow || e.wow.code !== 'WOW_SPLIT_BOX_EXISTS') throw e;
    // 구매 DB 에 그 번호의 박스 행이 남아 있다 (로켓은 이미 지운 발주취소 박스) — 지금 상태를 보내 지우게 하고 한 번 더
    await push(null, { force: true }).catch((e2) => { console.error('[rk] wow/box-split 남은 박스 행 정리 실패:', no, e2.message); throw e; });
    splitId = await begin();
  }
  const sp = { id: splitId, from_box_no: q.fromBoxNo, new_box_no: newBoxNo, box_size: q.boxSize };

  // ── 3) 번호 선점 ──
  try {
    await Wow.reserveBox(no, newBoxNo, q.boxSize);
  } catch (e) {
    await closeSplit(no, sp);
    throw e && e.boxTaken ? reject('WOW_SPLIT_BOX_EXISTS') : e;
  }

  // ── 4) 구매 DB 나누기 ──
  let committed;
  try {
    const r = await Wow.splitRpc('ft_wow_box_split_commit', { p_split_id: splitId, p_expect_lines: expect, p_cards: q.cards, p_box_total: o.boxTotal + 1 });
    committed = { ...sp, committed_at: new Date().toISOString(), moves: r.moves, from_lines: r.from_lines };
  } catch (e) {
    // 거절(아무것도 안 바뀜)이든 연결 오류(됐는지 모름)든 기록을 닫는다 — 닫으면서 실제로 어떻게 됐는지 안다
    const closed = await closeSplit(no, sp);
    if (closed && closed.committed_at) return done(true);   // 응답만 못 받았다 — 나눔은 됐고 로켓 박스도 맞췄다
    // 박스 줄이 구매 DB 와 달랐다 — 다음 시도를 위해 지금 상태를 보내 맞춰 둔다 (실패해도 끌어오기가 맞춘다)
    if (closed && e.wow && e.wow.code === 'WOW_SPLIT_STALE') {
      await push(null, { force: true }).catch((e2) => console.error('[rk] wow/box-split 다시 맞추기 실패:', no, e2.message));
    }
    throw e;
  }

  // ── 5) 로켓 박스에 쓰고 끝 — 여기서 실패해도 나눔은 된 것이다 (기록이 남아 이어서 끝낸다) ──
  try {
    await Wow.finishSplit(no, committed);
    return done(true);
  } catch (e) {
    console.error('[rk] wow/box-split 로켓 박스 쓰기 실패(다음 밀어주기 · 끌어오기가 이어서 한다):', no, e.message);
    return done(false);
  }
}

router.post('/api/wow/box-split', async (req, res) => {
  const parsed = WowSplit.parseRequest(req.body, S.BOX_SIZES);
  if (!parsed.ok) return res.status(400).json({ code: 'WOW_INVALID_INPUT', error: parsed.error });
  const q = parsed.value;
  try {
    // 이 로켓이 맡은 계정(ORDER_ACCOUNT_USERNAME)의 박스만
    if (q.userId.toLowerCase() !== String(await W.accountId()).toLowerCase()) return res.status(409).json({ code: 'WOW_BOX_NOT_FOUND', error: Wow.WOW_MSG.WOW_BOX_NOT_FOUND });
    const out = await Wow.wowOrder(q.orderNumber, (push) => splitLocked(q, push));
    console.log(`[rk] wow/box-split: ${out.orderNumber}-${out.fromBoxNo} → 새 🇨🇳📦${out.newBoxNo}(${out.boxSize}) ${out.movedQty}개 (${q.worker || '작업자 미입력'})${out.synced ? '' : ' · 로켓 박스 쓰기 대기'}`);
    res.json({ ok: true, ...out });
  } catch (e) {
    if (e.wow) return res.status(409).json({ code: e.wow.code, error: e.message });
    console.error('[rk] wow/box-split:', e);
    if (e.conn) return res.status(502).json({ code: 'WOW_CONN', error: e.message });
    res.status(500).json({ error: '박스 나누기 실패: ' + e.message });
  }
});

module.exports = router;

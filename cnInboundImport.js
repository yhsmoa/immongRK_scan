/**
 * CN입고 엑셀 해석 규칙 — 입고리스트(/inboundList) [Excel 업로드]
 *
 * 양식을 고정하지 않는다: 시트 · 머리글 행 · 열을 사람이 고르고, 고른 열을 기준으로 읽는다.
 * (재고관리 stock_management 의 [엑셀 추가] 모달과 같은 흐름)
 *
 * 순수 함수 (DOM·네트워크·DB 없음). 브라우저에서는 window.CnInboundImport, node 에서는 require 로 쓴다.
 *   화면: cnInboundUpload.js (모달) · 서버: routes/rkInbound.js (저장 전 normalizeItems 로 같은 규칙을 다시 확인)
 *   테스트: node tests/cnInboundImport.test.js
 *
 * 핵심 규칙
 *  · 필수 열 = 박스명 · 바코드 · 수량. 나머지(상품명 · 옵션명 · 중국번호 · 팔렛)는 있으면 고른다
 *  · 수량 열은 자동으로 고르지 않는다 — 입고 · 출고개수 · 전체처럼 수량으로 보이는 열이 여럿인 파일이 있고,
 *    잘못 잡으면 검사로 걸러지지 않은 채 입고 수량이 통째로 틀어진다
 *  · 'BR 박스만'(기본 켬): 박스명이 BR 로 시작하지 않는 행은 뺀다 (다른 업체 박스 · 합계 줄). 뺀 행 수는 화면에 보여 준다
 *  · 병합된 칸: 박스명 · 중국번호 · 팔렛은 병합 첫 칸의 값을 쓴다. 바코드 · 수량 · 이름은 채우지 않는다 (수량이 여러 번 더해지면 안 된다)
 *  · 바코드가 빈 행은 상품명이 있으면 받는다 — 올린 뒤 [바코드 업데이트] 로 채운다
 *  · 수량 0 은 제외, 음수 · 소수 · 글자는 오류. 오류가 하나라도 있으면 올리지 않는다
 *  · 옵션명은 상품명 뒤에 ", 옵션" 으로 붙인다. 상품명이 이미 그 옵션으로 끝나면 붙이지 않는다
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CnInboundImport = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ── 상수 ──
  const ROLES = ['box', 'barcode', 'qty', 'name', 'option', 'order', 'pallet'];   // 표에서 열을 누를 때 채워지는 순서
  const ROLE_LABELS = { box: '박스명', barcode: '바코드', qty: '수량', name: '상품명', option: '옵션명', order: '중국번호', pallet: '팔렛' };
  const REQUIRED = ['box', 'barcode', 'qty'];
  const MANUAL_ONLY = ['qty'];
  const FILL_MERGED = ['box', 'order', 'pallet'];
  const BOX_PREFIX = 'BR';
  const DEFAULT_SHEET = 'Sheet3';      // 예전 양식의 시트 이름 — 있으면 먼저 고른다
  const NO_HEADER = -1;                // 머리글 없는 시트 (첫 행부터 데이터)
  const HEADER_SCAN_ROWS = 10;         // 머리글 선택지 — 위에서부터 비어 있지 않은 행
  const QTY_MAX = 1000000;             // 한 줄 수량 상한 (바코드 열을 수량으로 잘못 고른 경우를 잡는다)
  const EXACT_DIGITS = 15;             // 엑셀 숫자 칸이 정확히 담는 자릿수

  // 머리글 별칭 (소문자 · 공백 없음). 앞의 것부터 맞춰 본다
  const ALIASES = {
    box: ['박스명', '박스번호', '박스위치', '박스', 'boxno', 'box', '箱号', '箱號'],
    barcode: ['바코드', '상품바코드', 'barcode', '条码', '條碼'],
    qty: ['수량', '출고개수', '개수', 'qty', 'quantity', '数量', '數量'],
    name: ['상품명', '제품명', '품명', 'productname', '品名', '商品名'],
    option: ['옵션명', '옵션', 'option', '规格', '規格'],
    order: ['중국번호', '주문번호', 'orderno', '订单号', '訂單號'],
    pallet: ['팔렛', '팔레트', '파레트', 'pallet', '托盘', '托盤'],
  };

  // ── 작은 함수 ──
  const norm = (v) => String(v == null ? '' : v).toLowerCase().replace(/\s+/g, '');
  const text = (v) => String(v == null ? '' : v).trim();
  const isBlank = (v) => v == null || (typeof v === 'string' && v.trim() === '');
  const isBlankRow = (row) => !row || row.every(isBlank);
  const emptyMapping = () => Object.fromEntries(ROLES.map((r) => [r, null]));

  // ============================================================
  // 1) 시트 읽기 — 값이 있는 범위만, 빈 행은 그대로 (엑셀 행 번호가 맞도록)
  //    { name, rows:[[값]], rowOffset, colOffset, columnCount, merges:[{r1,c1,r2,c2}] }  (행·열은 0부터, rows 기준)
  // ============================================================
  function readSheet(XLSX, name, ws) {
    const empty = { name, rows: [], rowOffset: 0, colOffset: 0, columnCount: 0, merges: [] };
    if (!ws) return empty;
    // 서식만 있는 칸 때문에 !ref 가 시트 끝까지 커진 파일이 있어 실제 값이 있는 범위를 잰다
    let range = null;
    for (const addr of Object.keys(ws)) {
      if (addr[0] === '!') continue;
      const cell = ws[addr];
      if (!cell || cell.t === 'z' || cell.v == null) continue;
      const { r, c } = XLSX.utils.decode_cell(addr);
      if (!range) range = { s: { r, c }, e: { r, c } };
      else {
        range.s.r = Math.min(range.s.r, r); range.s.c = Math.min(range.s.c, c);
        range.e.r = Math.max(range.e.r, r); range.e.c = Math.max(range.e.c, c);
      }
    }
    if (!range) return empty;
    const columnCount = range.e.c - range.s.c + 1;
    const raw = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: true, range });
    const rows = raw.map((row) => Array.from({ length: columnCount }, (_, i) => (row && row[i] != null ? row[i] : null)));
    const merges = (ws['!merges'] || []).map((m) => ({
      r1: m.s.r - range.s.r, c1: m.s.c - range.s.c, r2: m.e.r - range.s.r, c2: m.e.c - range.s.c,
    }));
    return { name, rows, rowOffset: range.s.r, colOffset: range.s.c, columnCount, merges };
  }

  function readWorkbook(XLSX, data) {
    let wb;
    try { wb = XLSX.read(data, { type: 'array' }); }
    catch (e) { throw new Error('엑셀 파일을 읽지 못했습니다. 손상되었거나 암호가 걸린 파일인지 확인해 주세요. (' + e.message + ')'); }
    if (!wb.SheetNames.length) throw new Error('엑셀 파일에 시트가 없습니다.');
    return wb.SheetNames.map((n) => readSheet(XLSX, n, wb.Sheets[n]));
  }

  // 처음 고를 시트 — 지난번 시트 이름 → 예전 양식(Sheet3) → 값이 있는 첫 시트
  function pickSheet(sheets, rememberedName) {
    for (const want of [rememberedName, DEFAULT_SHEET]) {
      const i = want ? sheets.findIndex((s) => s.name === want && s.rows.length) : -1;
      if (i >= 0) return i;
    }
    return Math.max(0, sheets.findIndex((s) => s.rows.length));
  }

  // 열 번호(0부터) → A, B, … AA
  function columnLetter(sheet, col) {
    let n = sheet.colOffset + col + 1, s = '';
    while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = (n - 1 - m) / 26; }
    return s;
  }
  const rowNumber = (sheet, r) => sheet.rowOffset + r + 1;

  // ============================================================
  // 2) 머리글 행 · 열 자동 추측
  // ============================================================
  function headerChoices(sheet) {
    const out = [];
    for (let i = 0; i < sheet.rows.length && out.length < HEADER_SCAN_ROWS; i++) if (!isBlankRow(sheet.rows[i])) out.push(i);
    return out;
  }
  function headerTexts(sheet, headerRow) {
    const row = headerRow === NO_HEADER ? [] : sheet.rows[headerRow] || [];
    return Array.from({ length: sheet.columnCount }, (_, i) => norm(row[i]));
  }
  // 영문 · 한자 별칭은 같은 글자만, 한글 3자 이상은 포함, 한글 2자는 끝에 올 때만 ('마스터박스' 가 '박스' 보다 먼저 잡히지 않게 같은 글자를 앞 단계에서 본다)
  function containsAlias(header, alias) {
    if (!/[가-힣]/.test(alias)) return header === alias;
    return alias.length >= 3 ? header.includes(alias) : header.endsWith(alias);
  }
  // ① 지난번에 고른 머리글 ② 별칭과 같은 머리글 ③ 별칭을 포함한 머리글. 한 열은 한 역할에만
  function guessMapping(sheet, headerRow, memory) {
    const headers = headerTexts(sheet, headerRow);
    const mapping = emptyMapping();
    const used = new Set();
    const assign = (role, match) => {
      if (mapping[role] !== null) return;
      const i = headers.findIndex((h, idx) => h && !used.has(idx) && match(h));
      if (i >= 0) { mapping[role] = i; used.add(i); }
    };
    for (const role of ROLES) if (memory && memory[role]) assign(role, (h) => h === memory[role]);
    for (const role of ROLES) for (const a of ALIASES[role]) assign(role, (h) => h === a);
    for (const role of ROLES) for (const a of ALIASES[role]) assign(role, (h) => containsAlias(h, a));
    return mapping;
  }
  // 화면의 처음 선택 — 사람이 고를 역할(수량)은 비운다
  function autoMapping(sheet, headerRow, memory) {
    const mapping = guessMapping(sheet, headerRow, memory);
    for (const role of MANUAL_ONLY) mapping[role] = null;
    return mapping;
  }
  // 추측이 가장 많이 맞는 행 (같으면 위쪽) → 글자 칸이 둘 이상인 첫 행 → 첫 행
  function detectHeaderRow(sheet, memory) {
    const choices = headerChoices(sheet);
    let best = null, bestScore = 0;
    for (const r of choices) {
      const m = guessMapping(sheet, r, memory);
      const score = ROLES.filter((x) => m[x] !== null).length;
      if (score > bestScore) { best = r; bestScore = score; }
    }
    if (best !== null) return best;
    const t = choices.find((r) => sheet.rows[r].filter((v) => typeof v === 'string' && v.trim()).length >= 2);
    return t !== undefined ? t : (choices[0] || 0);
  }

  // ============================================================
  // 3) 열 고르기
  // ============================================================
  const nextRole = (mapping) => ROLES.find((r) => mapping[r] === null) || null;
  const missingRoles = (mapping) => REQUIRED.filter((r) => mapping[r] === null);
  // 표의 열을 누름 — 이미 고른 열이면 해제, 아니면 다음 빈 역할에
  function toggleColumn(mapping, col) {
    const next = { ...mapping };
    const assigned = ROLES.filter((r) => mapping[r] === col);
    if (assigned.length) { assigned.forEach((r) => { next[r] = null; }); return next; }
    const role = nextRole(mapping);
    if (role) next[role] = col;
    return next;
  }
  // 같은 열을 두 역할에 고름 → 안내 문구들
  function mappingConflicts(sheet, mapping) {
    const by = new Map();
    for (const r of ROLES) if (mapping[r] !== null) by.set(mapping[r], [...(by.get(mapping[r]) || []), r]);
    return [...by].filter(([, list]) => list.length > 1)
      .map(([col, list]) => `${columnLetter(sheet, col)} 열을 ${list.map((r) => `'${ROLE_LABELS[r]}'`).join(' · ')}에 함께 골랐습니다`);
  }

  // ============================================================
  // 4) 칸 검사
  // ============================================================
  // 바코드 · 번호 칸 → 글자. 숫자 칸은 15자리 이내 정수만 (넘으면 이미 자릿수가 깎였다)
  function readIdCell(v) {
    if (typeof v !== 'number') return { value: text(v), error: null };
    if (!Number.isSafeInteger(v) || v < 0 || String(v).length > EXACT_DIGITS) {
      return { value: '', error: '숫자 형식 칸이라 자릿수가 깎였습니다. 엑셀에서 텍스트 형식으로 바꿔 주세요' };
    }
    return { value: String(v), error: null };
  }
  function readQtyCell(v) {
    if (isBlank(v)) return { value: null, error: '수량이 비어 있습니다' };
    const s = typeof v === 'number' ? v : String(v).replace(/[,\s]/g, '');
    if (typeof s === 'string' && !/^[+-]?\d+(\.\d+)?$/.test(s)) return { value: null, error: '수량이 숫자가 아닙니다' };
    const n = Number(s);
    if (!Number.isInteger(n)) return { value: null, error: '수량이 정수가 아닙니다' };
    if (n < 0) return { value: null, error: '수량이 음수입니다' };
    if (n > QTY_MAX) return { value: null, error: '수량이 너무 큽니다. 열을 맞게 골랐는지 확인해 주세요' };
    return { value: n + 0, error: null };
  }
  function joinName(name, option) {
    if (!name || !option) return name || option;
    const sq = (s) => s.replace(/\s+/g, '');
    return sq(name).endsWith(sq(option)) ? name : `${name}, ${option}`;
  }
  const isOwnBox = (box) => box.startsWith(BOX_PREFIX);

  /**
   * 고른 열로 행을 읽는다.
   * @returns {{ items:[{row, box_name, barcode, quantity, product_name, order_number, pallet}],
   *   errors:[{row, column, value, reason}], otherBoxRows:[], blankBoxRows:[], zeroRows:[], noBarcodeRows:[],
   *   headerLooksLikeData:boolean, boxCount:number, totalQty:number }}   row = 엑셀 행 번호
   */
  function parseRows(sheet, headerRow, mapping, opts) {
    const ownOnly = !opts || opts.ownOnly !== false;
    const out = { items: [], errors: [], otherBoxRows: [], blankBoxRows: [], zeroRows: [], noBarcodeRows: [], headerLooksLikeData: false, boxCount: 0, totalQty: 0 };
    const picked = ROLES.filter((r) => mapping[r] !== null);

    // 병합된 칸 → 병합 첫 칸의 값 (채워도 되는 역할의 열만)
    const filled = new Map();
    for (const role of FILL_MERGED) {
      const c = mapping[role];
      if (c === null) continue;
      for (const m of sheet.merges) {
        if (c < m.c1 || c > m.c2) continue;
        const v = sheet.rows[m.r1] ? sheet.rows[m.r1][m.c1] : null;
        for (let r = Math.max(m.r1, 0); r <= m.r2; r++) filled.set(`${r}|${role}`, v);
      }
    }
    const cell = (r, role) => {
      const c = mapping[role];
      if (c === null) return null;
      const v = sheet.rows[r][c];
      return isBlank(v) && filled.has(`${r}|${role}`) ? filled.get(`${r}|${role}`) : v;
    };

    if (headerRow !== NO_HEADER && sheet.rows[headerRow]) {
      out.headerLooksLikeData = isOwnBox(text(cell(headerRow, 'box'))) && readQtyCell(cell(headerRow, 'qty')).error === null;
    }

    for (let r = headerRow + 1; r < sheet.rows.length; r++) {
      // 병합으로 채운 값만 있는 줄도 빈 줄이다 → 그 줄의 원래 칸으로 본다
      if (picked.every((role) => isBlank(sheet.rows[r][mapping[role]]))) continue;
      const row = rowNumber(sheet, r);
      const box = text(cell(r, 'box'));
      if (ownOnly && !isOwnBox(box)) { (box ? out.otherBoxRows : out.blankBoxRows).push(row); continue; }

      const errors = [];
      const fail = (role, reason) => errors.push({ row, column: columnLetter(sheet, mapping[role]), value: text(cell(r, role)), reason });
      if (!box) fail('box', '박스명이 비어 있습니다');
      const name = joinName(text(cell(r, 'name')), text(cell(r, 'option')));
      const barcode = readIdCell(cell(r, 'barcode'));
      const order = readIdCell(cell(r, 'order'));
      const qty = readQtyCell(cell(r, 'qty'));
      if (barcode.error) fail('barcode', barcode.error);
      else if (!barcode.value && !name) fail('barcode', '바코드와 상품명이 모두 비어 있습니다');
      if (order.error) fail('order', order.error);
      if (qty.error) fail('qty', qty.error);
      if (errors.length) { out.errors.push(...errors); continue; }
      if (qty.value === 0) { out.zeroRows.push(row); continue; }
      if (!barcode.value) out.noBarcodeRows.push(row);

      out.items.push({
        row, box_name: box, barcode: barcode.value || null, quantity: qty.value, product_name: name || null,
        order_number: order.value || null, pallet: text(cell(r, 'pallet')) || null,
      });
      out.totalQty += qty.value;
    }
    out.boxCount = new Set(out.items.map((i) => i.box_name)).size;
    return out;
  }

  // ============================================================
  // 5) 서버 확인 — 화면이 보낸 행을 같은 규칙으로 다시 검사해 저장할 모양으로 (수량 칼럼은 글자)
  // ============================================================
  function normalizeItems(rows) {
    if (!Array.isArray(rows) || !rows.length) throw new Error('업로드할 행이 없습니다.');
    return rows.map((r, i) => {
      const x = r || {};
      const box = text(x.box_name), name = text(x.product_name), barcode = readIdCell(x.barcode), qty = readQtyCell(x.quantity);
      const bad = !box ? '박스명이 비어 있습니다' : barcode.error || qty.error
        || (qty.value === 0 ? '수량이 0입니다' : null) || (!barcode.value && !name ? '바코드와 상품명이 모두 비어 있습니다' : null);
      if (bad) throw new Error(`${x.row ? x.row + '행' : (i + 1) + '번째 줄'}: ${bad}`);
      return {
        pallet: text(x.pallet) || null, box_name: box, order_number: text(x.order_number) || null,
        product_name: name || null, quantity: String(qty.value), barcode: barcode.value || null,
      };
    });
  }

  return {
    ROLES, ROLE_LABELS, REQUIRED, BOX_PREFIX, NO_HEADER,
    readWorkbook, pickSheet, columnLetter, rowNumber, headerChoices, headerTexts, detectHeaderRow, autoMapping, emptyMapping,
    nextRole, missingRoles, toggleColumn, mappingConflicts, parseRows, normalizeItems, isBlankRow, text,
  };
}));

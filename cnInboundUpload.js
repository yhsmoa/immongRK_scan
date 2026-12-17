/**
 * CN입고 [Excel 업로드] 모달 — 입고리스트(/inboundList)
 * 사용: <script src="/cnInboundImport.js"></script><script src="/cnInboundUpload.js"></script> 후
 *   CnInboundUpload.open({ onDone:(shipmentCode, message)=>{...} })
 *
 * ① 파일 → ② 시트 · 머리글 행 → ③ 열 선택(표의 머리글을 누르거나 목록에서) → ④ 출고코드 → ⑤ 검사 결과 → [업로드]
 *  - 양식이 정해져 있지 않다. 해석 규칙은 전부 cnInboundImport.js (서버도 같은 파일로 다시 확인한다)
 *  - 업로드에 성공한 시트 이름 · 열 머리글을 이 브라우저에 기억해 다음 파일에서 먼저 고른다 (수량 열은 매번 직접 고른다)
 *  - 이미 있는 출고코드면 서버가 409 로 함께 지워질 건수를 알려 준다 → 확인받고 다시 보낸다
 */
(function () {
  const C = window.CnInboundImport;
  const XLSX_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
  const MEMORY_KEY = 'cn_inbound_mapping_v1';
  const PREVIEW_ROWS = 5;        // ③ 미리 보기 데이터 행
  const ERROR_LIMIT = 200;       // ⑤ 오류 목록 최대 줄
  const ROWS_SHOWN = 12;         // 행 번호를 나열할 최대 개수

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (n) => Number(n).toLocaleString();
  const rowList = (rows) => rows.slice(0, ROWS_SHOWN).join(', ') + (rows.length > ROWS_SHOWN ? ` 외 ${num(rows.length - ROWS_SHOWN)}개` : '');

  // ============================================================
  // 스타일
  // ============================================================
  const css = `
  .ciu-back{position:fixed;inset:0;background:rgba(15,23,42,.45);display:none;align-items:center;justify-content:center;z-index:10000;}
  .ciu-back.show{display:flex;}
  .ciu{display:flex;flex-direction:column;width:min(980px,calc(100vw - 32px));max-height:92vh;background:#fff;border-radius:14px;box-shadow:0 20px 50px rgba(15,23,42,.3);font-size:13px;color:#374151;}
  .ciu-head{display:flex;align-items:center;gap:10px;padding:18px 22px 12px;border-bottom:1px solid #eef2f7;}
  .ciu-head h3{margin:0;font-size:16px;color:#0f172a;}
  .ciu-head p{margin:0;font-size:12px;color:#94a3b8;}
  .ciu-x{margin-left:auto;width:28px;height:28px;border:0;border-radius:8px;background:none;font-size:20px;line-height:1;color:#64748b;cursor:pointer;}
  .ciu-x:hover{background:#f1f5f9;}
  .ciu-body{flex:1;min-height:0;overflow-y:auto;padding:14px 22px 6px;}
  .ciu-sec{margin-bottom:16px;}
  .ciu-sec.off{opacity:.45;pointer-events:none;}
  .ciu-sec>h4{margin:0 0 8px;font-size:13px;color:#0f172a;}
  .ciu-sec>h4 i{font-style:normal;color:#4f46e5;margin-right:4px;}
  .ciu-sec>h4 small{margin-left:6px;font-size:11.5px;font-weight:400;color:#94a3b8;}
  .ciu-drop{position:relative;display:block;padding:16px 14px;border:2px dashed #e2e8f0;border-radius:12px;background:#f8fafc;text-align:center;cursor:pointer;}
  .ciu-drop:hover,.ciu-drop.over{border-color:#4f46e5;background:#eef2ff;}
  .ciu-drop.has{border-style:solid;border-color:#c7d2fe;}
  .ciu-drop:focus-within{box-shadow:0 0 0 3px rgba(99,102,241,.15);}
  .ciu-drop input{position:absolute;width:1px;height:1px;opacity:0;}
  .ciu-drop b{font-weight:600;color:#0f172a;word-break:break-all;}
  .ciu-drop span{display:block;margin-top:4px;font-size:12px;color:#64748b;}
  .ciu-row{display:flex;flex-wrap:wrap;gap:10px;}
  .ciu-row label{flex:1 1 220px;min-width:0;}
  .ciu-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px;}
  .ciu-lb{display:flex;align-items:center;gap:6px;margin-bottom:4px;font-size:12px;font-weight:600;color:#374151;}
  .ciu-lb em{font-style:normal;font-weight:500;font-size:10.5px;color:#94a3b8;}
  .ciu-lb em.next{font-weight:600;color:#4f46e5;}
  .ciu select,.ciu input[type=text]{width:100%;min-width:0;height:34px;padding:0 10px;border:1px solid #e2e8f0;border-radius:9px;background:#fff;font-size:12.5px;color:#0f172a;outline:none;}
  .ciu select:focus,.ciu input[type=text]:focus,.ciu .isnext select{border-color:#818cf8;box-shadow:0 0 0 3px rgba(99,102,241,.12);}
  .ciu-guide{display:flex;gap:10px;margin:12px 0 6px;font-size:12px;}
  .ciu-guide span{flex:1;}
  .ciu-guide b{color:#4f46e5;}
  .ciu-link{border:0;background:none;padding:0 2px;font-size:12px;color:#64748b;text-decoration:underline;cursor:pointer;}
  .ciu-pv{overflow-x:auto;border:1px solid #e2e8f0;border-radius:10px;}
  .ciu table{width:auto;min-width:0;table-layout:auto;border-collapse:collapse;font-size:12px;}
  .ciu table th,.ciu table td{position:static;max-width:190px;padding:4px 8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left;border:0;border-right:1px solid #eef2f7;border-bottom:1px solid #eef2f7;font-size:12px;color:#374151;}
  .ciu table th{background:#f8fafc;font-weight:600;color:#64748b;vertical-align:bottom;}
  .ciu table .rn{background:#f8fafc;color:#94a3b8;text-align:right;}
  .ciu table tr.hd td{font-weight:700;}
  .ciu table .on{background:#eef2ff;}
  .ciu table .ck{cursor:pointer;user-select:none;}
  .ciu table .ck:hover{background:#e0e7ff;}
  .ciu table .ck:focus-visible{outline:2px solid #4f46e5;outline-offset:-2px;}
  .ciu-bd{display:inline-block;margin-left:5px;padding:0 6px;border-radius:4px;background:#4f46e5;color:#fff;font-size:10.5px;line-height:1.6;}
  .ciu-ck{display:flex;align-items:center;gap:7px;margin-top:10px;font-size:12.5px;cursor:pointer;}
  .ciu-stats{display:flex;flex-wrap:wrap;gap:8px;}
  .ciu-stats div{flex:1 1 110px;padding:8px 12px;border:1px solid #e2e8f0;border-radius:10px;font-size:11.5px;color:#64748b;}
  .ciu-stats b{display:block;margin-top:2px;font-size:16px;color:#0f172a;}
  .ciu-stats .bad{border-color:#fca5a5;background:#fef2f2;}
  .ciu-stats .bad b{color:#dc2626;}
  .ciu-box{margin-top:10px;padding:10px 12px;border:1px solid #e2e8f0;border-radius:10px;background:#f8fafc;font-size:12px;line-height:1.7;}
  .ciu-box.bad{border-color:#fca5a5;background:#fef2f2;color:#b91c1c;}
  .ciu-box.warn{border-color:#fcd34d;background:#fffbeb;color:#92400e;}
  .ciu-box ul{margin:0;padding-left:18px;}
  .ciu-list{max-height:220px;margin-top:8px;overflow:auto;border:1px solid #e2e8f0;border-radius:8px;background:#fff;}
  .ciu-list table{width:100%;}
  .ciu-empty{padding:14px;border:1px dashed #e2e8f0;border-radius:10px;text-align:center;font-size:12px;color:#94a3b8;}
  .ciu-foot{display:flex;align-items:center;gap:8px;padding:12px 22px 16px;border-top:1px solid #eef2f7;}
  .ciu-foot p{flex:1;min-width:0;margin:0;font-size:12px;color:#dc2626;}
  `;

  // ============================================================
  // 상태
  // ============================================================
  let back = null, $ = null, onDone = null, seq = 0;
  const fresh = () => ({ file: null, reading: false, readError: '', sheets: [], sheetIdx: 0, headerRow: 0, mapping: C.emptyMapping(), ownOnly: true, plan: null, saving: false, error: '' });
  let st = fresh();
  const sheet = () => st.sheets[st.sheetIdx] || null;
  const hasRows = () => !!sheet() && sheet().rows.length > 0;

  // ── 지난번 선택 기억 (저장소를 못 쓰면 자동 추측만) ──
  function readMemory() {
    try { const m = JSON.parse(localStorage.getItem(MEMORY_KEY)); return m && typeof m === 'object' ? { sheet: m.sheet || null, roles: m.roles || {} } : { sheet: null, roles: {} }; }
    catch (_) { return { sheet: null, roles: {} }; }
  }
  function saveMemory() {
    const heads = C.headerTexts(sheet(), st.headerRow), roles = {};
    for (const r of C.ROLES) if (st.mapping[r] !== null && heads[st.mapping[r]]) roles[r] = heads[st.mapping[r]];
    try { localStorage.setItem(MEMORY_KEY, JSON.stringify({ sheet: sheet().name, roles })); } catch (_) { /* 기억만 안 될 뿐 */ }
  }

  let libLoading = null;
  function loadXlsx() {
    if (window.XLSX) return Promise.resolve();
    if (!libLoading) libLoading = new Promise((ok, no) => {
      const s = document.createElement('script');
      s.src = XLSX_SRC; s.onload = ok;
      s.onerror = () => { libLoading = null; s.remove(); no(new Error('엑셀 라이브러리를 불러오지 못했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요.')); };
      document.head.appendChild(s);
    });
    return libLoading;
  }

  // ============================================================
  // 동작
  // ============================================================
  async function loadFile(file) {
    if (!file || st.saving) return;
    const my = ++seq;
    Object.assign(st, { readError: '', error: '' });
    if (!/\.(xlsx|xls)$/i.test(file.name)) { st.readError = '엑셀 파일(.xlsx, .xls)만 올릴 수 있습니다.'; return render(); }
    st.reading = true; render();
    try {
      await loadXlsx();
      const sheets = C.readWorkbook(window.XLSX, new Uint8Array(await file.arrayBuffer()));
      if (my !== seq) return;
      st.file = file; st.sheets = sheets;
      applySheet(C.pickSheet(sheets, readMemory().sheet));
    } catch (e) {
      if (my !== seq) return;
      Object.assign(st, { file: null, sheets: [], mapping: C.emptyMapping(), plan: null, readError: e.message });
    }
    st.reading = false; render();
  }
  function applySheet(i) {
    st.sheetIdx = i;
    if (hasRows()) applyHeader(C.detectHeaderRow(sheet(), readMemory().roles));
    else { st.mapping = C.emptyMapping(); check(); }
  }
  function applyHeader(r) { st.headerRow = r; st.mapping = C.autoMapping(sheet(), r, readMemory().roles); check(); }
  // 고른 것이 바뀔 때마다 다시 검사 (파일이 이미 브라우저에 있어 서버를 부르지 않는다)
  function check() {
    st.error = '';
    const ready = hasRows() && !C.missingRoles(st.mapping).length && !C.mappingConflicts(sheet(), st.mapping).length;
    st.plan = ready ? C.parseRows(sheet(), st.headerRow, st.mapping, { ownOnly: st.ownOnly }) : null;
  }
  const code = () => $('#ciuCode').value.trim();
  const canSave = () => !st.saving && !st.reading && !!st.plan && !st.plan.errors.length && st.plan.items.length > 0 && !!code();

  async function save() {
    if (!canSave()) return;
    const shipmentCode = code(), items = st.plan.items;
    st.saving = true; st.error = ''; render();
    try {
      let replace;
      for (;;) {
        const res = await fetch('/api/inbound/upload', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ shipmentCode, items, replace }) });
        const j = await res.json().catch(() => ({}));
        if (res.status === 409 && j.needConfirm) {
          const c = j.counts;
          const lost = [c.allocs ? `출고배정 ${num(c.allocs)}건` : '', c.arranges ? `재고정리 ${num(c.arranges)}건` : ''].filter(Boolean).join(' · ');
          const ok = window.confirm(`출고코드 '${shipmentCode}' 는 이미 있습니다 (${num(c.items)}행).\n\n이번 엑셀 ${num(items.length)}행으로 덮어쓸까요?`
            + (lost ? `\n\n⚠ 이 출고코드의 ${lost}도 함께 지워지며 되돌릴 수 없습니다.` : '')
            + (c.arranges ? '\n이미 재고로 올린 수량이 다시 남은상품으로 잡힙니다.' : ''));
          if (!ok) { st.saving = false; return render(); }
          replace = j.token;
          continue;
        }
        if (!res.ok) throw new Error(j.error || `업로드 실패 (${res.status})`);
        saveMemory();
        hide();
        if (onDone) onDone(shipmentCode, j.message || '업로드 완료');
        return;
      }
    } catch (e) { st.saving = false; st.error = e.message; render(); }
  }
  function hide() { back.classList.remove('show'); seq++; st = fresh(); }
  function close() {
    if (st.saving) return;
    if (st.file && !window.confirm('창을 닫을까요? 올린 파일과 열 선택이 사라집니다.')) return;
    hide();
  }

  // ============================================================
  // 그리기
  // ============================================================
  const colName = (c) => {
    const s = sheet(), h = st.headerRow === C.NO_HEADER ? '' : C.text((s.rows[st.headerRow] || [])[c]);
    return `${C.columnLetter(s, c)}${h ? ' · ' + h : ''}`;
  };
  function drawFile() {
    const el = $('#ciuDrop');
    el.classList.toggle('has', !!st.file);
    $('#ciuFileText').innerHTML = st.reading ? '<b>엑셀 읽는 중…</b>'
      : st.file ? `<b>${esc(st.file.name)}</b><span>다른 파일을 고르려면 클릭하거나 끌어놓으세요</span>`
        : '<b>엑셀 파일을 끌어놓거나 클릭해서 고르세요</b><span>박스명 · 바코드 · 수량 열이 있으면 됩니다 (시트 · 열 순서 무관)</span>';
    $('#ciuReadErr').innerHTML = st.readError ? `<div class="ciu-box bad">${esc(st.readError)}</div>` : '';
  }
  function drawSheet() {
    $('#ciuSecSheet').classList.toggle('off', !sheet());
    $('#ciuSheet').innerHTML = st.sheets.map((s, i) => `<option value="${i}"${i === st.sheetIdx ? ' selected' : ''}>${esc(s.name)}${s.rows.length ? '' : ' (비어 있음)'}</option>`).join('');
    const s = sheet();
    $('#ciuHeader').innerHTML = hasRows() ? C.headerChoices(s).map((r) => `<option value="${r}"${r === st.headerRow ? ' selected' : ''}>${C.rowNumber(s, r)}행 — ${esc(s.rows[r].map(C.text).filter(Boolean).slice(0, 4).join(' · '))}</option>`).join('')
      + `<option value="${C.NO_HEADER}"${st.headerRow === C.NO_HEADER ? ' selected' : ''}>머리글 없음 — 첫 행부터 데이터</option>` : '';
  }
  function drawMap() {
    const box = $('#ciuMap');
    $('#ciuSecMap').classList.toggle('off', !hasRows());
    if (!hasRows()) { box.innerHTML = `<div class="ciu-empty">${sheet() ? '이 시트에는 값이 없습니다. 다른 시트를 고르세요' : '파일과 시트를 고르면 열을 고를 수 있습니다'}</div>`; return; }
    const s = sheet(), next = C.nextRole(st.mapping), cols = Array.from({ length: s.columnCount }, (_, i) => i);
    const rolesAt = (c) => C.ROLES.filter((r) => st.mapping[r] === c);
    const conflicts = C.mappingConflicts(s, st.mapping);
    const keep = box.querySelector('.ciu-pv'), left = keep ? keep.scrollLeft : 0;

    const fields = C.ROLES.map((r) => {
      const must = C.REQUIRED.includes(r);
      return `<label class="${r === next ? 'isnext' : ''}"><span class="ciu-lb">${C.ROLE_LABELS[r]}<em>${must ? '필수' : '선택'}</em>${r === next ? '<em class="next">다음</em>' : ''}</span>
        <select data-role="${r}"><option value="">${must ? '— 열을 고르세요 —' : '선택 안 함'}</option>${cols.map((c) => `<option value="${c}"${st.mapping[r] === c ? ' selected' : ''}>${esc(colName(c))}</option>`).join('')}</select></label>`;
    }).join('');
    const guide = next ? (C.REQUIRED.includes(next) ? `아래 표에서 <b>${C.ROLE_LABELS[next]}</b> 열의 머리글을 누르세요` : `필수 열은 모두 골랐습니다 · <b>${C.ROLE_LABELS[next]}</b> 열이 있으면 머리글을 누르세요 (선택)`)
      : '열을 모두 골랐습니다 · 고른 열을 다시 누르면 해제됩니다';

    const cls = (c) => [rolesAt(c).length ? 'on' : '', rolesAt(c).length || next ? 'ck' : ''].join(' ');
    const ck = (c) => (rolesAt(c).length || next ? `data-col="${c}"` : '');
    const tip = (c) => esc(rolesAt(c).length ? `눌러서 '${rolesAt(c).map((r) => C.ROLE_LABELS[r]).join(' · ')}' 해제` : next ? `눌러서 '${C.ROLE_LABELS[next]}' 열로 지정` : '');
    const data = [];
    for (let r = st.headerRow + 1; r < s.rows.length && data.length < PREVIEW_ROWS; r++) if (!C.isBlankRow(s.rows[r])) data.push(r);
    const cells = (r, f) => cols.map((c) => { const t = esc(C.text(s.rows[r][c])); return f(c, t); }).join('');
    box.innerHTML = `<div class="ciu-grid">${fields}</div>
      ${conflicts.length ? `<div class="ciu-box bad">${conflicts.map(esc).join('<br>')}</div>` : ''}
      <div class="ciu-guide"><span>${guide}</span><button type="button" class="ciu-link" id="ciuClear">선택 초기화</button></div>
      <div class="ciu-pv"><table><thead><tr><th class="rn"></th>${cols.map((c) => `<th class="${cls(c)}" ${ck(c)} tabindex="0" title="${tip(c)}">${C.columnLetter(s, c)}${rolesAt(c).map((r) => `<span class="ciu-bd">${C.ROLE_LABELS[r]}</span>`).join('')}</th>`).join('')}</tr></thead><tbody>
      ${st.headerRow === C.NO_HEADER ? '' : `<tr class="hd"><td class="rn">${C.rowNumber(s, st.headerRow)}</td>${cells(st.headerRow, (c, t) => `<td class="${cls(c)}" ${ck(c)} title="${t}">${t}</td>`)}</tr>`}
      ${data.map((r) => `<tr><td class="rn">${C.rowNumber(s, r)}</td>${cells(r, (c, t) => `<td class="${rolesAt(c).length ? 'on' : ''}" title="${t}">${t}</td>`)}</tr>`).join('')}
      </tbody></table></div>`;
    box.querySelector('.ciu-pv').scrollLeft = left;
  }
  function drawCheck() {
    const p = st.plan, el = $('#ciuCheck');
    $('#ciuSecCheck').classList.toggle('off', !p);
    if (!p) { el.innerHTML = '<div class="ciu-empty">필수 열(박스명 · 바코드 · 수량)을 모두 고르면 자동으로 검사합니다</div>'; return; }
    const notes = [];
    if (p.otherBoxRows.length) notes.push(`${C.BOX_PREFIX} 로 시작하지 않는 박스 ${num(p.otherBoxRows.length)}행은 뺍니다 (행 ${rowList(p.otherBoxRows)})`);
    if (p.blankBoxRows.length) notes.push(`박스명이 빈 ${num(p.blankBoxRows.length)}행은 뺍니다 (행 ${rowList(p.blankBoxRows)})`);
    if (p.noBarcodeRows.length) notes.push(`바코드가 빈 ${num(p.noBarcodeRows.length)}행은 바코드 없이 올립니다. 올린 뒤 [바코드 업데이트] 로 채워 주세요 (행 ${rowList(p.noBarcodeRows)})`);
    el.innerHTML = `<div class="ciu-stats"><div>올릴 행<b>${num(p.items.length)}</b></div><div>박스<b>${num(p.boxCount)}</b></div><div>총 수량<b>${num(p.totalQty)}</b></div><div class="${p.errors.length ? 'bad' : ''}">오류<b>${num(p.errors.length)}</b></div></div>
      ${p.headerLooksLikeData ? `<div class="ciu-box warn">머리글로 고른 ${C.rowNumber(sheet(), st.headerRow)}행이 상품 행처럼 보입니다. 이 행은 올라가지 않으니 ②에서 머리글 행을 확인해 주세요.</div>` : ''}
      ${p.zeroRows.length ? `<div class="ciu-box warn">수량이 0인 ${num(p.zeroRows.length)}행은 뺍니다. 수량 열(${esc(colName(st.mapping.qty))})을 맞게 골랐는지 확인해 주세요. (행 ${rowList(p.zeroRows)})</div>` : ''}
      ${p.errors.length ? `<div class="ciu-box bad">오류 ${num(p.errors.length)}건이 있어 올릴 수 없습니다. 열 선택을 바꾸거나 엑셀을 고쳐 다시 올려 주세요.<div class="ciu-list"><table><thead><tr><th>엑셀 행</th><th>열</th><th>값</th><th>사유</th></tr></thead><tbody>${p.errors.slice(0, ERROR_LIMIT).map((e) => `<tr><td>${e.row}</td><td>${e.column}</td><td title="${esc(e.value)}">${esc(e.value) || '(빈 칸)'}</td><td style="max-width:none">${esc(e.reason)}</td></tr>`).join('')}</tbody></table></div>${p.errors.length > ERROR_LIMIT ? `외 ${num(p.errors.length - ERROR_LIMIT)}건` : ''}</div>` : ''}
      ${notes.length ? `<div class="ciu-box"><ul>${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul></div>` : ''}
      ${!p.items.length && !p.errors.length ? '<div class="ciu-box warn">올릴 행이 없습니다. 열 선택과 위 안내를 확인해 주세요.</div>' : ''}
      ${p.items.length ? `<div class="ciu-list"><table><thead><tr><th>행</th><th>박스명</th><th>중국번호</th><th>상품명</th><th>수량</th><th>바코드</th></tr></thead><tbody>${p.items.slice(0, PREVIEW_ROWS).map((i) => `<tr><td>${i.row}</td><td>${esc(i.box_name)}</td><td>${esc(i.order_number)}</td><td style="max-width:360px" title="${esc(i.product_name)}">${esc(i.product_name)}</td><td>${num(i.quantity)}</td><td>${esc(i.barcode)}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
  }
  function drawFoot() {
    $('#ciuErr').textContent = st.error;
    const b = $('#ciuSave');
    b.disabled = !canSave();
    b.textContent = st.saving ? '업로드 중…' : st.plan && st.plan.items.length && !st.plan.errors.length ? `업로드 (${num(st.plan.items.length)}행)` : '업로드';
    $('#ciuCancel').disabled = st.saving;
    back.querySelectorAll('.ciu-body select, .ciu-body input, .ciu-body button').forEach((x) => { x.disabled = st.saving; });
  }
  function render() { drawFile(); drawSheet(); drawMap(); drawCheck(); drawFoot(); }

  // ============================================================
  // 틀 (처음 열 때 한 번)
  // ============================================================
  function build() {
    const style = document.createElement('style'); style.textContent = css; document.head.appendChild(style);
    back = document.createElement('div'); back.className = 'ciu-back';
    back.innerHTML = `<div class="ciu" role="dialog" aria-modal="true" aria-labelledby="ciuTitle">
      <div class="ciu-head"><h3 id="ciuTitle">Excel 업로드</h3><p>양식이 정해져 있지 않습니다. 엑셀에서 쓸 열을 직접 고르세요.</p><button type="button" class="ciu-x" id="ciuX" aria-label="닫기">×</button></div>
      <div class="ciu-body">
        <section class="ciu-sec"><h4><i>①</i>파일</h4><label class="ciu-drop" id="ciuDrop"><input type="file" id="ciuFile" accept=".xlsx,.xls"><div id="ciuFileText"></div></label><div id="ciuReadErr"></div></section>
        <section class="ciu-sec" id="ciuSecSheet"><h4><i>②</i>시트<small>머리글 행 아래가 데이터입니다</small></h4><div class="ciu-row"><label><span class="ciu-lb">시트</span><select id="ciuSheet"></select></label><label><span class="ciu-lb">머리글 행</span><select id="ciuHeader"></select></label></div></section>
        <section class="ciu-sec" id="ciuSecMap"><h4><i>③</i>열 선택<small>표의 머리글을 차례로 누르거나 목록에서 고르세요 · 업로드하면 이 선택을 기억합니다 (수량은 매번 선택)</small></h4><div id="ciuMap"></div>
          <label class="ciu-ck"><input type="checkbox" id="ciuOwn" checked> 박스명이 ${C.BOX_PREFIX} 로 시작하는 행만 올리기</label></section>
        <section class="ciu-sec"><h4><i>④</i>출고코드<small>같은 출고코드가 있으면 확인한 뒤 덮어씁니다</small></h4><div class="ciu-row"><label style="flex:0 1 240px"><input type="text" id="ciuCode" placeholder="출고코드" autocomplete="off" aria-label="출고코드"></label></div></section>
        <section class="ciu-sec" id="ciuSecCheck"><h4><i>⑤</i>검사 결과</h4><div id="ciuCheck"></div></section>
      </div>
      <div class="ciu-foot"><p id="ciuErr" role="alert"></p><button type="button" class="btn" id="ciuCancel">취소</button><button type="button" class="btn primary" id="ciuSave">업로드</button></div></div>`;
    document.body.appendChild(back);
    $ = (s) => back.querySelector(s);

    // ── 파일 ──
    const drop = $('#ciuDrop');
    $('#ciuFile').addEventListener('change', (e) => { const f = e.target.files[0]; loadFile(f); e.target.value = ''; });
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); loadFile(e.dataTransfer.files[0]); });
    // ── 시트 · 머리글 · 열 ──
    $('#ciuSheet').addEventListener('change', (e) => { applySheet(Number(e.target.value)); render(); });
    $('#ciuHeader').addEventListener('change', (e) => { applyHeader(Number(e.target.value)); render(); });
    $('#ciuOwn').addEventListener('change', (e) => { st.ownOnly = e.target.checked; check(); render(); });
    const map = $('#ciuMap');
    map.addEventListener('change', (e) => {
      const role = e.target.dataset.role; if (!role) return;
      st.mapping = { ...st.mapping, [role]: e.target.value === '' ? null : Number(e.target.value) }; check(); render();
    });
    const pickCol = (t) => {
      const c = t.closest('[data-col]'); if (!c || st.saving) return false;
      st.mapping = C.toggleColumn(st.mapping, Number(c.dataset.col)); check(); render(); return true;
    };
    map.addEventListener('click', (e) => { if (e.target.id === 'ciuClear') { st.mapping = C.emptyMapping(); check(); render(); } else pickCol(e.target); });
    map.addEventListener('keydown', (e) => {
      if ((e.key !== 'Enter' && e.key !== ' ') || e.target.tagName !== 'TH') return;
      const col = e.target.dataset.col;
      if (pickCol(e.target)) { e.preventDefault(); const th = map.querySelector(`th[data-col="${col}"]`); if (th) th.focus(); }
    });
    // ── 출고코드 · 바닥 ──
    $('#ciuCode').addEventListener('input', () => { st.error = ''; drawFoot(); });
    $('#ciuCode').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) save(); });
    $('#ciuSave').addEventListener('click', save);
    $('#ciuCancel').addEventListener('click', close);
    $('#ciuX').addEventListener('click', close);
    let downOnBack = false;                       // 창 안에서 끌다가 바깥에서 놓은 것은 닫기가 아니다
    back.addEventListener('mousedown', (e) => { downOnBack = e.target === back; });
    back.addEventListener('click', (e) => { if (downOnBack && e.target === back) close(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && back.classList.contains('show')) close(); });
  }

  window.CnInboundUpload = {
    open(opts) {
      if (!back) build();
      onDone = (opts && opts.onDone) || null;
      st = fresh();
      $('#ciuCode').value = ''; $('#ciuOwn').checked = true;
      render();
      back.classList.add('show');
      loadXlsx().catch(() => {});                 // 미리 받아 둔다 — 실패하면 파일을 고를 때 다시 시도하고 알린다
    },
  };
})();

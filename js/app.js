/* app.js — логика приложения «Оперативный журнал аварий и неисправностей» */
(function () {
  'use strict';

  /* ---------- Подписи ---------- */
  const TYPE_LABEL = { accident: 'Авария', fault: 'Неисправность', request: 'Заявка' };
  const SEV_LABEL = { high: 'Высокая', medium: 'Средняя', low: 'Низкая' };
  const STATUS_LABEL = { open: 'Открыта', in_progress: 'В работе', fixed: 'Устранена' };

  const LS_AUTHOR = 'fj_author';
  const LS_THEME = 'fj_theme';
  const LS_ROLE = 'fj_role';
  const LS_PIN = 'fj_pin_hash';

  /* ---------- Роли ---------- */
  const ROLE_LABEL = { operator: 'Мастер цеха', executor: 'Исполнитель', admin: 'Администратор' };
  const ROLE_ICON = { operator: 'clipboard', executor: 'wrench', admin: 'shield' };
  const ROLE_DESC = {
    operator: 'Создаю заявки о неисправностях, смотрю журнал',
    executor: 'Устраняю неисправности, отмечаю, что сделано',
    admin: 'Полный доступ: правка, удаление, справочники'
  };

  /* ---------- Состояние ---------- */
  const state = { sections: [], cabinets: [], records: [] };
  const ui = {
    journal: { status: 'active', sectionId: '', cabinetId: '', period: 'all', q: '' },
    add: null,
    cabinets: { q: '', showAdd: false },
    cabinetEdit: {},
    sections: { addOpen: false, editId: null },
    role: null
  };

  let timerId = null;
  let scanStopper = null;

  const app = document.getElementById('app');
  const topbarSub = document.getElementById('topbar-sub');

  /* ---------- Тема ---------- */
  function applyTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    const btn = document.getElementById('theme-toggle');
    if (btn) btn.innerHTML = ic(t === 'dark' ? 'sun' : 'moon');
  }

  function initTheme() {
    let t = null;
    try { t = localStorage.getItem(LS_THEME); } catch (e) { /* ignore */ }
    if (!t) {
      t = (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
    }
    applyTheme(t);
  }

  function toggleTheme() {
    const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    const next = cur === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem(LS_THEME, next); } catch (e) { /* ignore */ }
    applyTheme(next);
  }

  /* ---------- Маршрутизация ---------- */
  function parseRoute() {
    const raw = (location.hash || '').replace(/^#\/?/, '');
    const qi = raw.indexOf('?');
    const path = qi >= 0 ? raw.slice(0, qi) : raw;
    const query = new URLSearchParams(qi >= 0 ? raw.slice(qi + 1) : '');
    return { parts: path.split('/').filter(Boolean), query };
  }

  function onRoute() {
    if (timerId) { clearInterval(timerId); timerId = null; }
    const r = parseRoute();
    const page = r.parts[0] || 'journal';
    if (page === 'add') renderAdd(r.query);
    else if (page === 'cabinets') renderCabinets();
    else if (page === 'cabinet') renderCabinet(r.parts[1]);
    else if (page === 'sections') renderSections();
    else if (page === 'summary') renderSummary();
    else if (page === 'record') renderRecord(r.parts[1]);
    else renderJournal();
    window.scrollTo(0, 0);
  }

  function setActiveNav(name) {
    document.querySelectorAll('#bottom-nav .nav-item').forEach((a) => {
      a.classList.toggle('active', a.getAttribute('data-nav') === name);
    });
  }

  function setSub(title, badge) {
    if (!topbarSub) return;
    topbarSub.innerHTML = '<span class="sub-title">' + esc(title) + '</span>'
      + (badge != null && badge !== '' ? '<span class="sub-badge">' + esc(badge) + '</span>' : '');
  }

  function emptyState(iconName, title, sub) {
    return '<div class="empty-state">' + ic(iconName, 'ic-xl')
      + (title ? '<div class="empty-title">' + esc(title) + '</div>' : '')
      + (sub ? '<div class="empty-sub">' + esc(sub) + '</div>' : '')
      + '</div>';
  }

  function focusField(id) {
    const el = document.getElementById(id);
    if (el && el.focus) { try { el.focus(); } catch (e) { /* ignore */ } }
  }

  /* ---------- Роли и PIN ---------- */
  function getStoredRole() {
    try {
      const r = localStorage.getItem(LS_ROLE);
      return (r === 'operator' || r === 'executor' || r === 'admin') ? r : null;
    } catch (e) {
      return null;
    }
  }

  function isAdmin() { return ui.role === 'admin'; }
  function canResolve() { return ui.role === 'executor' || ui.role === 'admin'; }

  function updateRoleButton() {
    const btn = document.getElementById('role-toggle');
    if (!btn) return;
    const r = ui.role || 'operator';
    btn.innerHTML = ic(ROLE_ICON[r] || 'user');
    btn.title = 'Роль: ' + (ROLE_LABEL[r] || '—');
    btn.setAttribute('aria-label', btn.title);
    btn.classList.toggle('role-admin', r === 'admin');
  }

  function roleOptHtml(value, cur) {
    return `<button type="button" class="role-opt${cur === value ? ' on' : ''}" data-role-opt="${value}">
      ${ic(ROLE_ICON[value])}
      <span class="ro-body">
        <span class="ro-title">${ROLE_LABEL[value]}</span>
        <span class="ro-desc">${ROLE_DESC[value]}</span>
      </span>
    </button>`;
  }

  function openRoleSheet(required) {
    const overlay = document.getElementById('role-overlay');
    const sheet = document.getElementById('role-sheet');
    sheet.innerHTML = `
      <div class="sheet-title">${required ? 'Кто вы на этом устройстве?' : 'Роль на этом устройстве'}</div>
      <div class="sheet-sub">${required
        ? 'Роль определяет доступные действия. Сменить её можно в шапке; вход в «Администратор» — по PIN.'
        : 'Роль определяет, что доступно на этом телефоне.'}</div>
      ${roleOptHtml('operator', ui.role)}
      ${roleOptHtml('executor', ui.role)}
      ${roleOptHtml('admin', ui.role)}
      ${required ? '' : '<button type="button" class="btn btn-block" id="role-cancel">Отмена</button>'}`;
    overlay.classList.add('open');
    sheet.querySelectorAll('[data-role-opt]').forEach((b) => b.addEventListener('click', () => {
      requestRoleChange(b.getAttribute('data-role-opt'));
    }));
    const cancel = sheet.querySelector('#role-cancel');
    if (cancel) cancel.addEventListener('click', closeRoleSheet);
  }

  function closeRoleSheet() {
    document.getElementById('role-overlay').classList.remove('open');
  }

  function hasPin() {
    try { return !!localStorage.getItem(LS_PIN); } catch (e) { return false; }
  }

  function openPinSheet() {
    const overlay = document.getElementById('pin-overlay');
    const sheet = document.getElementById('pin-sheet');
    const first = !hasPin();
    sheet.innerHTML = first
      ? `
      <div class="sheet-title">Задайте PIN администратора</div>
      <div class="sheet-sub">PIN понадобится для входа в режим администратора на этом устройстве (от 4 цифр). Забытый PIN сбрасывается только очисткой данных приложения.</div>
      <div class="form-grid">
        <label class="field"><span>PIN</span><input id="pin-new" type="password" inputmode="numeric" autocomplete="new-password" placeholder="Не менее 4 цифр"></label>
        <label class="field"><span>Повторите PIN</span><input id="pin-new2" type="password" inputmode="numeric" autocomplete="new-password"></label>
      </div>
      <div class="sheet-error" id="pin-error"></div>
      <div class="sheet-actions">
        <button type="button" class="btn" id="pin-cancel">Отмена</button>
        <button type="button" class="btn btn-primary" id="pin-ok">Включить</button>
      </div>`
      : `
      <div class="sheet-title">Вход для администратора</div>
      <div class="sheet-sub">Введите PIN администратора, чтобы открыть управление.</div>
      <div class="form-grid">
        <label class="field"><span>PIN</span><input id="pin-code" type="password" inputmode="numeric" autocomplete="off"></label>
      </div>
      <div class="sheet-error" id="pin-error"></div>
      <div class="sheet-actions">
        <button type="button" class="btn" id="pin-cancel">Отмена</button>
        <button type="button" class="btn btn-primary" id="pin-ok">Войти</button>
      </div>`;
    overlay.classList.add('open');
    const err = document.getElementById('pin-error');
    document.getElementById('pin-cancel').addEventListener('click', closePinSheet);
    const okBtn = document.getElementById('pin-ok');
    okBtn.addEventListener('click', async () => {
      if (first) {
        const p1 = document.getElementById('pin-new').value.trim();
        const p2 = document.getElementById('pin-new2').value.trim();
        if (!/^\d{4,}$/.test(p1)) { err.textContent = 'PIN — не менее 4 цифр'; return; }
        if (p1 !== p2) { err.textContent = 'PIN не совпадает'; return; }
        const h = await hashPin(p1);
        try { localStorage.setItem(LS_PIN, h); } catch (e) { /* ignore */ }
        closePinSheet();
        closeRoleSheet();
        applyRole('admin');
      } else {
        const p = document.getElementById('pin-code').value.trim();
        if (!p) { err.textContent = 'Введите PIN'; return; }
        const h = await hashPin(p);
        let stored = '';
        try { stored = localStorage.getItem(LS_PIN) || ''; } catch (e) { /* ignore */ }
        if (h !== stored) { err.textContent = 'Неверный PIN'; return; }
        closePinSheet();
        closeRoleSheet();
        applyRole('admin');
      }
    });
    sheet.querySelectorAll('input').forEach((inp) => inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); okBtn.click(); }
    }));
    const firstInput = document.getElementById(first ? 'pin-new' : 'pin-code');
    if (firstInput) setTimeout(() => { try { firstInput.focus(); } catch (e) { /* ignore */ } }, 50);
  }

  function closePinSheet() {
    document.getElementById('pin-overlay').classList.remove('open');
  }

  function applyRole(role) {
    ui.role = role;
    try { localStorage.setItem(LS_ROLE, role); } catch (e) { /* ignore */ }
    updateRoleButton();
    onRoute();
    toast('Роль: ' + ROLE_LABEL[role]);
  }

  function requestRoleChange(role) {
    if (role === ui.role) { closeRoleSheet(); return; }
    if (role === 'admin') { openPinSheet(); return; }
    if (ui.role === 'admin' && !confirm('Выйти из режима администратора?')) return;
    applyRole(role);
    closeRoleSheet();
  }



  /* ---------- Бейджи и карточка записи ---------- */
  function typeBadge(t) { return `<span class="badge type-${esc(t)}">${esc(TYPE_LABEL[t] || t)}</span>`; }
  function sevBadge(s) { return `<span class="badge sev-${esc(s)}">${esc(SEV_LABEL[s] || s)}</span>`; }
  function stBadge(s) { return `<span class="badge st-${esc(s)}">${esc(STATUS_LABEL[s] || s)}</span>`; }

  function recordCardHtml(r) {
    const dur = (r.status === 'fixed' && r.fixedAt)
      ? 'Устранено за ' + fmtDuration(r.fixedAt - r.createdAt)
      : 'Прошло ' + fmtDuration(Date.now() - r.createdAt);
    const desc = r.description
      ? esc(truncate(r.description, 150))
      : '<span class="muted">Без описания</span>';
    const sol = r.solution
      ? '<div class="record-solution">' + ic('wrench', 'ic-sm')
        + '<span class="rs-label">Сделано:</span><span class="rs-text">' + esc(truncate(r.solution, 120)) + '</span></div>'
      : '';
    const photos = (r.photos && r.photos.length)
      ? ' · <span class="photo-count">' + ic('camera', 'ic-sm') + r.photos.length + '</span>'
      : '';
    return `
      <a class="card record-card status-${esc(r.status)}" href="#/record/${esc(r.id)}">
        <div class="record-top">${typeBadge(r.type)} ${sevBadge(r.severity)} ${stBadge(r.status)}</div>
        <div class="record-title">${esc(r.cabinetCode)} <span class="muted">· ${esc(r.sectionName)}</span></div>
        <div class="record-loc">${ic('map-pin', 'ic-sm')}<span>${esc(r.location)}</span></div>
        <div class="record-desc">${desc}</div>
        ${sol}
        <div class="record-foot">
          <span>${fmtDateTime(r.createdAt)}</span>
          <span>${dur}${photos}</span>
        </div>
      </a>`;
  }

  /* ---------- Журнал ---------- */
  function cabinetsForFilter() {
    const f = ui.journal;
    return state.cabinets
      .filter((c) => !f.sectionId || c.sectionId === f.sectionId)
      .slice()
      .sort((a, b) => a.code.localeCompare(b.code, 'ru'));
  }

  function filteredRecords() {
    const f = ui.journal;
    const now = Date.now();
    return state.records.filter((r) => {
      if (f.status === 'active' && r.status === 'fixed') return false;
      if (f.status === 'fixed' && r.status !== 'fixed') return false;
      if (f.sectionId && r.sectionId !== f.sectionId) return false;
      if (f.cabinetId && r.cabinetId !== f.cabinetId) return false;
      if (f.period === 'today' && !isSameDay(r.createdAt, now)) return false;
      if (f.period === '7d' && r.createdAt < now - 7 * 86400000) return false;
      if (f.period === '30d' && r.createdAt < now - 30 * 86400000) return false;
      if (f.q) {
        const hay = [r.cabinetCode, r.sectionName, r.location, r.description, r.solution, r.author].join(' ').toLowerCase();
        if (hay.indexOf(f.q.toLowerCase()) === -1) return false;
      }
      return true;
    }).sort((a, b) => b.createdAt - a.createdAt);
  }

  function chipHtml(value, label, count) {
    const on = ui.journal.status === value ? ' on' : '';
    return `<button type="button" class="chip${on}" data-jstatus="${value}">${label} <span class="cnt">${count}</span></button>`;
  }

  function renderJournal() {
    setActiveNav('journal');
    setSub('Журнал', fmtDate(Date.now()));
    const f = ui.journal;
    const totalActive = state.records.filter((r) => r.status !== 'fixed').length;
    const totalFixed = state.records.filter((r) => r.status === 'fixed').length;

    const secOpts = ['<option value="">Все участки</option>']
      .concat(state.sections.map((s) =>
        `<option value="${esc(s.id)}"${f.sectionId === s.id ? ' selected' : ''}>${esc(s.name)}</option>`))
      .join('');
    const cabOpts = ['<option value="">Все шкафы</option>']
      .concat(cabinetsForFilter().map((c) =>
        `<option value="${esc(c.id)}"${f.cabinetId === c.id ? ' selected' : ''}>${esc(c.code)}</option>`))
      .join('');

    app.innerHTML = `
      <section class="screen">
        <div class="chips">
          ${chipHtml('active', 'Активные', totalActive)}
          ${chipHtml('fixed', 'Устранённые', totalFixed)}
          ${chipHtml('all', 'Все', state.records.length)}
        </div>
        <div class="card filters">
          <div class="row-2">
            <select id="f-section" aria-label="Участок">${secOpts}</select>
            <select id="f-cabinet" aria-label="Шкаф">${cabOpts}</select>
          </div>
          <div class="row-2">
            <input id="f-search" type="search" placeholder="Поиск: шкаф, неисправность, что сделано…" value="${esc(f.q)}" aria-label="Поиск">
            <select id="f-period" aria-label="Период">
              <option value="all"${f.period === 'all' ? ' selected' : ''}>За всё время</option>
              <option value="today"${f.period === 'today' ? ' selected' : ''}>Сегодня</option>
              <option value="7d"${f.period === '7d' ? ' selected' : ''}>7 дней</option>
              <option value="30d"${f.period === '30d' ? ' selected' : ''}>30 дней</option>
            </select>
          </div>
        </div>
        <div id="journal-list"></div>
      </section>`;

    renderJournalList();

    app.querySelectorAll('[data-jstatus]').forEach((btn) => {
      btn.addEventListener('click', () => {
        ui.journal.status = btn.getAttribute('data-jstatus');
        renderJournal();
      });
    });

    const fSection = document.getElementById('f-section');
    const fCab = document.getElementById('f-cabinet');
    fSection.addEventListener('change', () => {
      ui.journal.sectionId = fSection.value;
      ui.journal.cabinetId = '';
      fCab.innerHTML = ['<option value="">Все шкафы</option>']
        .concat(cabinetsForFilter().map((c) => `<option value="${esc(c.id)}">${esc(c.code)}</option>`))
        .join('');
      fCab.value = '';
      renderJournalList();
    });
    fCab.addEventListener('change', () => {
      ui.journal.cabinetId = fCab.value;
      renderJournalList();
    });
    const fPeriod = document.getElementById('f-period');
    fPeriod.addEventListener('change', () => {
      ui.journal.period = fPeriod.value;
      renderJournalList();
    });
    const fSearch = document.getElementById('f-search');
    let searchTimer = null;
    fSearch.addEventListener('input', () => {
      ui.journal.q = fSearch.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(renderJournalList, 120);
    });
  }

  function renderJournalList() {
    const el = document.getElementById('journal-list');
    if (!el) return;
    const list = filteredRecords();
    if (!list.length) {
      el.innerHTML = emptyState('inbox', 'Записей пока нет', 'Нажмите «+» внизу, чтобы добавить запись об аварии или неисправности.');
      return;
    }
    el.innerHTML = list.map(recordCardHtml).join('');
  }

  /* ---------- Определение платформы / возможностей ---------- */
  function isIOS() {
    const ua = navigator.userAgent || '';
    if (/iPad|iPhone|iPod/.test(ua)) return true;
    return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1; // iPadOS «как Mac»
  }

  /* Web Speech API на iPhone/iPad ненадёжен и роняет страницу — там диктуем
     через кнопку микрофона на клавиатуре iOS (она есть у любого поля ввода) */
  function speechSupported() {
    if (!(window.SpeechRecognition || window.webkitSpeechRecognition)) return false;
    if (isIOS()) return false;
    return true;
  }

  /* ---------- Новая запись ---------- */
  function newAddState() {
    let author = '';
    try { author = localStorage.getItem(LS_AUTHOR) || ''; } catch (e) { /* ignore */ }
    return {
      sectionId: '', cabinetId: '',
      newSectionName: '', newCabCode: '',
      location: '', type: 'accident', severity: 'medium',
      description: '', solution: '', photos: [], author: author
    };
  }

  function ensureAddState(query) {
    if (!ui.add) ui.add = newAddState();
    const cabRef = query && query.get ? query.get('cab') : null;
    if (cabRef) {
      const c = findCabinetByRef(cabRef);
      if (c) {
        ui.add.sectionId = c.sectionId || '';
        ui.add.cabinetId = c.id;
        ui.add.location = c.location || '';
      }
    }
  }

  /* Поиск шкафа по ссылке из QR / коду с наклейки: id, токен FJ-XXXXXXXX или обозначение */
  function findCabinetByRef(ref) {
    if (ref == null) return null;
    const s = String(ref).trim();
    if (!s) return null;
    let c = state.cabinets.find((x) => x.id === s);
    if (c) return c;
    const up = s.toUpperCase();
    c = state.cabinets.find((x) => x.qrToken && String(x.qrToken).toUpperCase() === up);
    if (c) return c;
    c = state.cabinets.find((x) => x.code && String(x.code).toUpperCase() === up);
    return c || null;
  }

  /* Распознанный QR может быть токеном, обозначением шкафа или ссылкой вида
     https://…/#/add?cab=FJ-XXXXXXXX — токен ищем и внутри строки */
  function findCabinetByScan(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    const direct = findCabinetByRef(s);
    if (direct) return direct;
    const up = s.toUpperCase();
    for (let i = 0; i < state.cabinets.length; i++) {
      const t = state.cabinets[i].qrToken;
      if (t && up.indexOf(String(t).toUpperCase()) !== -1) return state.cabinets[i];
    }
    return null;
  }

  /* Применить найденный шкаф: в открытой форме записи — подставить, иначе открыть форму */
  function pickScannedCabinet(cab) {
    if (!cab) return;
    toast('Шкаф: ' + cab.code);
    if (document.getElementById('add-form') && ui.add) {
      ui.add.sectionId = cab.sectionId || '';
      ui.add.cabinetId = cab.id;
      ui.add.location = cab.location || '';
      renderAdd(new URLSearchParams());
    } else {
      window.location.hash = '#/add?cab=' + encodeURIComponent(cab.id);
    }
  }

  /* Содержимое QR-наклейки: ссылка, открывающая форму записи для шкафа
     (камера iPhone/Android распознаёт её и открывает приложение), а если
     приложение открыто не по http(s) или ссылка длинная — просто токен */
  function cabinetQrText(cab) {
    const token = cab.qrToken || cab.code || '';
    try {
      if (location.protocol === 'http:' || location.protocol === 'https:') {
        const url = location.origin + location.pathname + '#/add?cab=' + encodeURIComponent(token);
        if (url.length <= 100) return url;
      }
    } catch (e) { /* ignore */ }
    return token;
  }

  function segBtn(kind, value, label, current, extra) {
    const on = current === value ? ' on' : '';
    return `<button type="button" data-${kind}="${esc(value)}" class="${on}${extra ? ' ' + extra : ''}">${esc(label)}</button>`;
  }

  function syncAddInputs() {
    const a = ui.add;
    if (!a) return;
    const g = (id) => document.getElementById(id);
    if (g('a-desc')) a.description = g('a-desc').value;
    if (g('a-solution')) a.solution = g('a-solution').value;
    if (g('a-author')) a.author = g('a-author').value;
    if (g('a-location')) a.location = g('a-location').value;
    if (g('a-new-section')) a.newSectionName = g('a-new-section').value;
    if (g('a-new-cab')) a.newCabCode = g('a-new-cab').value;
  }

  function renderAdd(query) {
    setActiveNav('add');
    setSub('Новая запись', fmtDate(Date.now()));
    ensureAddState(query);
    const a = ui.add;

    const secOptions = ['<option value="">— выберите участок —</option>']
      .concat(state.sections.map((s) =>
        `<option value="${esc(s.id)}"${a.sectionId === s.id ? ' selected' : ''}>${esc(s.name)}</option>`))
      .concat([`<option value="__new"${a.sectionId === '__new' ? ' selected' : ''}>+ Новый участок…</option>`])
      .join('');

    let cabList = state.cabinets.slice();
    if (a.sectionId && a.sectionId !== '__new') {
      cabList = cabList.filter((c) => c.sectionId === a.sectionId);
    }
    cabList.sort((x, y) => x.code.localeCompare(y.code, 'ru'));

    const showSecInCab = !a.sectionId || a.sectionId === '__new';
    const cabOptions = ['<option value="">— выберите шкаф —</option>']
      .concat(cabList.map((c) => {
        const sec = state.sections.find((s) => s.id === c.sectionId);
        const label = c.code + (showSecInCab ? ' · ' + (sec ? sec.name : 'без участка') : '') + ' — ' + c.location;
        return `<option value="${esc(c.id)}"${a.cabinetId === c.id ? ' selected' : ''}>${esc(label)}</option>`;
      }))
      .concat([`<option value="__new"${a.cabinetId === '__new' ? ' selected' : ''}>+ Новый шкаф…</option>`])
      .join('');

    const speechOK = speechSupported();
    const photoThumbs = a.photos.map((src, i) => `
      <div class="photo-thumb">
        <img src="${src}" alt="Фото ${i + 1}" data-lightbox="${i}">
        <button type="button" class="x" data-remove-photo="${i}" aria-label="Удалить фото">✕</button>
      </div>`).join('');

    app.innerHTML = `<section class="screen">${buildAddFormHtml(a, secOptions, cabOptions, speechOK, photoThumbs)}</section>`;
    bindAddForm();
  }

  function buildAddFormHtml(a, secOptions, cabOptions, speechOK, photoThumbs) {
    const role = ui.role || 'operator';
    const admin = role === 'admin';
    const withSolution = role === 'executor' || admin;
    const descRequired = !admin;
    const isNewCab = a.cabinetId === '__new';
    const hasCab = !!a.cabinetId && !isNewCab;
    const locationBlock = isNewCab
      ? `
        <label class="field">
          <span>Место установки шкафа *</span>
          <input id="a-location" type="text" placeholder="Например: 2 этаж, у входа в щитовую" value="${esc(a.location)}">
        </label>`
      : `
        <div class="field">
          <span>Место установки шкафа</span>
          <div class="ro-box${hasCab ? '' : ' muted'}" id="a-location-ro">
            ${ic('map-pin')}<span>${hasCab ? esc(a.location || '—') : 'Выберите шкаф — место подставится автоматически'}</span>
          </div>
        </div>`;

    return `
      <form id="add-form" class="form-grid" autocomplete="off">
        <button type="button" class="btn btn-soft btn-block btn-scan" id="a-scan">${ic('qr')}Сканировать QR шкафа</button>

        <div class="card form-grid">
          <label class="field">
            <span>Участок *</span>
            <select id="a-section">${secOptions}</select>
          </label>
          ${a.sectionId === '__new' ? `
          <label class="field">
            <span>Название нового участка *</span>
            <input id="a-new-section" type="text" placeholder="Например: Цех №2 — упаковка" value="${esc(a.newSectionName)}">
          </label>` : ''}
          <label class="field">
            <span>Электрический шкаф *</span>
            <select id="a-cabinet">${cabOptions}</select>
          </label>
          ${isNewCab ? `
          <label class="field">
            <span>Обозначение нового шкафа *</span>
            <input id="a-new-cab" type="text" placeholder="Например: ЩС-12" value="${esc(a.newCabCode)}">
          </label>` : ''}
          ${locationBlock}
        </div>

        <div class="card form-grid">
          ${admin ? `
          <div class="field">
            <span>Тип</span>
            <div class="segmented">
              ${segBtn('atype', 'accident', 'Авария', a.type, 'type-accident')}
              ${segBtn('atype', 'fault', 'Неисправность', a.type, 'type-fault')}
              ${segBtn('atype', 'request', 'Заявка', a.type, 'type-request')}
            </div>
          </div>
          <div class="field">
            <span>Критичность</span>
            <div class="segmented">
              ${segBtn('asev', 'high', 'Высокая', a.severity, 'sev-high')}
              ${segBtn('asev', 'medium', 'Средняя', a.severity, 'sev-medium')}
              ${segBtn('asev', 'low', 'Низкая', a.severity, 'sev-low')}
            </div>
          </div>` : ''}
          <label class="field">
            <span>Неисправность — что случилось${descRequired ? ' *' : ''}</span>
            <textarea id="a-desc" placeholder="Что произошло, что видно, какие автоматы сработали…">${esc(a.description)}</textarea>
          </label>
          ${speechOK ? `<button type="button" class="btn btn-sm" id="a-voice">${ic('mic')}Продиктовать описание</button>`
            : (isIOS() ? '<div class="hint">На iPhone текст можно надиктовать кнопкой микрофона на клавиатуре.</div>' : '')}
          ${withSolution ? `
          <label class="field">
            <span>Что сделано, чтобы заработало</span>
            <textarea id="a-solution" placeholder="Например: заменил контактор KM2, протянул клеммы…">${esc(a.solution || '')}</textarea>
          </label>` : ''}
        </div>

        <div class="card form-grid">
          <span class="field-label">Фото с места (до 3)</span>
          <input type="file" id="a-photo-input" accept="image/*" capture="environment" hidden>
          <div class="photo-add">
            <button type="button" class="btn btn-sm" id="a-photo-btn">${ic('camera')}Добавить фото</button>
          </div>
          ${a.photos.length ? `<div class="photo-thumbs">${photoThumbs}</div>` : ''}
          <label class="field">
            <span>Автор (кто внёс запись)</span>
            <input id="a-author" type="text" placeholder="Фамилия или имя" value="${esc(a.author)}">
          </label>
        </div>

        <button type="submit" class="btn btn-primary btn-block btn-lg" id="a-save">${role === 'operator' ? ic('send') + 'Отправить заявку' : ic('check') + 'Создать запись'}</button>
      </form>`;
  }


  function bindAddForm() {
    const a = ui.add;
    const byId = (id) => document.getElementById(id);

    byId('a-section').addEventListener('change', (e) => {
      syncAddInputs();
      a.sectionId = e.target.value;
      a.cabinetId = '';
      a.newCabCode = '';
      if (a.sectionId !== '__new') a.newSectionName = '';
      renderAdd(new URLSearchParams());
    });

    byId('a-cabinet').addEventListener('change', (e) => {
      syncAddInputs();
      a.cabinetId = e.target.value;
      if (a.cabinetId === '__new') {
        a.location = '';
      } else {
        const c = state.cabinets.find((x) => x.id === a.cabinetId);
        a.location = c ? (c.location || '') : '';
      }
      renderAdd(new URLSearchParams());
    });

    const locInput = byId('a-location');
    if (locInput) locInput.addEventListener('input', (e) => { a.location = e.target.value; });
    byId('a-desc').addEventListener('input', (e) => { a.description = e.target.value; });
    if (byId('a-solution')) {
      byId('a-solution').addEventListener('input', (e) => { a.solution = e.target.value; });
    }
    byId('a-author').addEventListener('input', (e) => { a.author = e.target.value; });
    if (byId('a-new-section')) {
      byId('a-new-section').addEventListener('input', (e) => { a.newSectionName = e.target.value; });
    }
    if (byId('a-new-cab')) {
      byId('a-new-cab').addEventListener('input', (e) => { a.newCabCode = e.target.value; });
    }

    app.querySelectorAll('[data-atype]').forEach((b) => b.addEventListener('click', () => {
      syncAddInputs();
      a.type = b.getAttribute('data-atype');
      renderAdd(new URLSearchParams());
    }));
    app.querySelectorAll('[data-asev]').forEach((b) => b.addEventListener('click', () => {
      syncAddInputs();
      a.severity = b.getAttribute('data-asev');
      renderAdd(new URLSearchParams());
    }));

    byId('a-scan').addEventListener('click', () => startScan());

    byId('a-photo-btn').addEventListener('click', () => byId('a-photo-input').click());
    byId('a-photo-input').addEventListener('change', async (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      if (!files.length) return;
      syncAddInputs();
      for (const file of files) {
        if (a.photos.length >= 3) { toast('Не более 3 фото'); break; }
        try {
          a.photos.push(await compressImage(file, 1000, 0.6));
        } catch (err) {
          toast('Не удалось обработать фото');
        }
      }
      renderAdd(new URLSearchParams());
    });

    app.querySelectorAll('[data-remove-photo]').forEach((btn) => btn.addEventListener('click', () => {
      syncAddInputs();
      a.photos.splice(Number(btn.getAttribute('data-remove-photo')), 1);
      renderAdd(new URLSearchParams());
    }));

    app.querySelectorAll('[data-lightbox]').forEach((img) => img.addEventListener('click', () => {
      openLightbox(a.photos[Number(img.getAttribute('data-lightbox'))]);
    }));

    const voiceBtn = byId('a-voice');
    if (voiceBtn) {
      let rec = null;
      voiceBtn.addEventListener('click', () => {
        try {
          const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
          if (!SR) return;
          if (rec) {
            try { rec.stop(); } catch (err) { /* ignore */ }
            return;
          }
          rec = new SR();
          rec.lang = 'ru-RU';
          rec.interimResults = false;
          rec.maxAlternatives = 1;
          voiceBtn.innerHTML = ic('mic') + 'Остановить диктовку';
          rec.onresult = (ev) => {
            try {
              let text = '';
              for (let i = 0; i < ev.results.length; i++) {
                text += (i ? ' ' : '') + ev.results[i][0].transcript;
              }
              a.description = (a.description ? a.description + ' ' : '') + text;
              const ta = byId('a-desc');
              if (ta) ta.value = a.description;
            } catch (e) { /* ignore */ }
          };
          rec.onerror = () => { toast('Не удалось распознать речь'); };
          rec.onend = () => {
            rec = null;
            const b = byId('a-voice');
            if (b) b.innerHTML = ic('mic') + 'Продиктовать описание';
          };
          rec.start();
        } catch (err) {
          rec = null;
          try { voiceBtn.innerHTML = ic('mic') + 'Продиктовать описание'; } catch (e) { /* ignore */ }
          toast('Не удалось запустить диктовку');
        }
      });
    }

    byId('add-form').addEventListener('submit', (e) => {
      e.preventDefault();
      syncAddInputs();
      saveAddForm();
    });
  }

  async function saveAddForm() {
    const a = ui.add;
    if (!a) return;
    const role = ui.role || 'operator';
    if (role !== 'admin' && !a.description.trim()) {
      toast('Опишите неисправность — что случилось');
      focusField('a-desc');
      return;
    }

    let section = null;
    if (a.sectionId === '__new') {
      const name = a.newSectionName.trim();
      if (!name) { toast('Укажите название нового участка'); focusField('a-new-section'); return; }
      section = { id: uid(), name: name, code: '', responsible: '', active: true };
    } else if (a.sectionId) {
      section = state.sections.find((s) => s.id === a.sectionId) || null;
    }
    if (!section) { toast('Выберите участок'); focusField('a-section'); return; }

    let cabinet = null;
    if (a.cabinetId === '__new') {
      const code = a.newCabCode.trim();
      if (!code) { toast('Укажите обозначение нового шкафа'); focusField('a-new-cab'); return; }
      if (!a.location.trim()) { toast('Укажите место установки шкафа'); focusField('a-location'); return; }
      cabinet = {
        id: uid(), code: code, sectionId: section.id,
        location: a.location.trim(), note: '', qrToken: genToken()
      };
    } else if (a.cabinetId) {
      cabinet = state.cabinets.find((c) => c.id === a.cabinetId) || null;
    }
    if (!cabinet) { toast('Выберите шкаф или создайте новый'); focusField('a-cabinet'); return; }

    const loc = a.cabinetId === '__new' ? a.location.trim() : (cabinet.location || 'Место не указано');
    const btn = document.getElementById('a-save');
    if (btn) { btn.disabled = true; btn.textContent = 'Сохранение…'; }

    try {
      if (a.sectionId === '__new') {
        await DB.put('sections', section);
        state.sections.push(section);
        sortSections();
      }
      if (a.cabinetId === '__new') {
        cabinet.location = loc;
        await DB.put('cabinets', cabinet);
        state.cabinets.push(cabinet);
      }

      const now = Date.now();
      const solution = role === 'operator' ? '' : (a.solution || '').trim();
      const autoFixed = !!solution;
      const rec = {
        id: uid(),
        createdAt: now,
        updatedAt: now,
        sectionId: section.id,
        sectionName: section.name,
        cabinetId: cabinet.id,
        cabinetCode: cabinet.code,
        location: loc,
        type: role === 'admin' ? a.type : 'fault',
        severity: role === 'admin' ? a.severity : 'medium',
        description: a.description.trim(),
        solution: solution,
        photos: a.photos.slice(),
        status: autoFixed ? 'fixed' : 'open',
        author: a.author.trim(),
        fixedAt: autoFixed ? now : null,
        comments: [],
        history: autoFixed
          ? [{ at: now, text: 'Запись создана' }, { at: now, text: 'Статус: Устранена' }]
          : [{ at: now, text: 'Запись создана' }]
      };
      await DB.put('records', rec);
      state.records.push(rec);
      if (a.author.trim()) {
        try { localStorage.setItem(LS_AUTHOR, a.author.trim()); } catch (e) { /* ignore */ }
      }
      ui.add = null;
      toast(role === 'operator' ? 'Заявка отправлена' : 'Запись сохранена');
      window.location.hash = '#/record/' + rec.id;
    } catch (err) {
      console.error(err);
      toast('Ошибка сохранения: ' + err.message);
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = role === 'operator' ? ic('send') + 'Отправить заявку' : ic('check') + 'Создать запись';
      }
    }
  }

  /* ---------- Карточка записи ---------- */
  function renderRecord(id) {
    if (timerId) { clearInterval(timerId); timerId = null; }
    setActiveNav('journal');
    const r = state.records.find((x) => x.id === id);
    if (!r) {
      app.innerHTML = `<section class="screen"><a class="back-link" href="#/journal">${ic('arrow-left', 'ic-sm')}Журнал</a>${emptyState('clipboard', 'Запись не найдена')}</section>`;
      return;
    }
    setSub('Запись', fmtDateTime(r.createdAt));

    const photosHtml = (r.photos && r.photos.length)
      ? `<div class="photo-thumbs">${r.photos.map((src, i) =>
          `<div class="photo-thumb"><img src="${src}" alt="Фото ${i + 1}" data-lightbox="${i}"></div>`).join('')}</div>`
      : '';

    const timerHtml = (r.status === 'fixed' && r.fixedAt)
      ? `<div class="timer-line">${ic('check', 'ic-sm')}Устранено за ${fmtDuration(r.fixedAt - r.createdAt)}</div>`
      : `<div class="timer-line">${ic('clock', 'ic-sm')}Прошло: <span id="rec-timer">${fmtDuration(Date.now() - r.createdAt)}</span></div>`;

    let actions = '';
    if (canResolve()) {
      if (r.status === 'open') {
        actions = '<button type="button" class="btn" data-rec-status="in_progress">Взять в работу</button>'
          + '<button type="button" class="btn btn-ok" data-rec-status="fixed">Устранено</button>';
      } else if (r.status === 'in_progress') {
        actions = '<button type="button" class="btn btn-ok" data-rec-status="fixed">Устранено</button>'
          + '<button type="button" class="btn btn-ghost" data-rec-status="open">Вернуть в открытые</button>';
      } else {
        actions = '<button type="button" class="btn" data-rec-status="in_progress">Вернуть в работу</button>';
      }
    }

    const comments = r.comments || [];
    const commentsHtml = comments.length
      ? comments.map((c) =>
          `<div class="comment"><div class="who">${esc(c.author || '—')} · ${fmtDateTime(c.at)}</div><div>${esc(c.text)}</div></div>`).join('')
      : '<div class="hint">Комментариев пока нет.</div>';

    const historyHtml = (r.history || []).map((h) =>
      `<div class="history-item"><span>${fmtDateTime(h.at)}</span><span>${esc(h.text)}</span></div>`).join('');

    app.innerHTML = `
      <section class="screen">
        <a class="back-link" href="#/journal">${ic('arrow-left', 'ic-sm')}Журнал</a>

        <div class="card rec-detail-head">
          <div class="record-top">${typeBadge(r.type)} ${sevBadge(r.severity)} ${stBadge(r.status)}</div>
          <div class="rec-detail-title">${esc(r.cabinetCode)}</div>
          <div class="meta-list">
            <div class="meta-row"><span class="k">Участок</span><span>${esc(r.sectionName)}</span></div>
            <div class="meta-row"><span class="k">Место установки</span><span>${esc(r.location)}</span></div>
            <div class="meta-row"><span class="k">Создана</span><span>${fmtDateTime(r.createdAt)}</span></div>
            <div class="meta-row"><span class="k">Автор</span><span>${esc(r.author || '—')}</span></div>
            ${r.fixedAt ? `<div class="meta-row"><span class="k">Устранена</span><span>${fmtDateTime(r.fixedAt)}</span></div>` : ''}
          </div>
          ${timerHtml}
        </div>

        <div class="card">
          <div class="section-title">Неисправность — что случилось</div>
          <div class="desc-block">${r.description ? esc(r.description) : '<span class="muted">Без описания</span>'}</div>
          ${photosHtml}
        </div>

        <div class="card form-grid">
          <div class="section-title">${ic('wrench', 'ic-sm')}Что сделано, чтобы заработало</div>
          ${canResolve()
            ? `<textarea id="rec-solution" placeholder="Например: заменил контактор KM2, протянул клеммы…">${esc(r.solution || '')}</textarea>
               <button type="button" class="btn btn-sm" id="rec-solution-save">${ic('save')}Сохранить</button>`
            : `<div class="desc-block">${r.solution ? esc(r.solution) : '<span class="muted">Пока не заполнено</span>'}</div>`}
        </div>

        ${actions ? `<div class="card status-actions">${actions}</div>` : ''}

        <div class="card">
          <div class="section-title">Комментарии</div>
          ${commentsHtml}
          ${canResolve() ? `
          <form id="comment-form" class="comment-form">
            <input id="comment-input" type="text" placeholder="Добавить комментарий…">
            <button type="submit" class="btn btn-sm btn-primary">OK</button>
          </form>` : ''}
        </div>

        <div class="card">
          <div class="section-title">История</div>
          ${historyHtml || '<div class="hint">—</div>'}
        </div>

        ${isAdmin() ? `<button type="button" class="btn btn-danger btn-block" id="rec-delete">${ic('trash')}Удалить запись</button>` : ''}
      </section>`;

    app.querySelectorAll('[data-rec-status]').forEach((b) => b.addEventListener('click', () => {
      changeRecordStatus(r.id, b.getAttribute('data-rec-status'));
    }));

    const solSave = document.getElementById('rec-solution-save');
    if (solSave) solSave.addEventListener('click', () => saveRecordSolution(r.id));

    const commentForm = document.getElementById('comment-form');
    if (commentForm) {
      commentForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const input = document.getElementById('comment-input');
        const text = input.value.trim();
        if (!text) return;
        r.comments = r.comments || [];
        let author = '';
        try { author = localStorage.getItem(LS_AUTHOR) || ''; } catch (e) { /* ignore */ }
        r.comments.push({ at: Date.now(), text: text, author: author });
        r.updatedAt = Date.now();
        await DB.put('records', r);
        renderRecord(r.id);
      });
    }

    app.querySelectorAll('[data-lightbox]').forEach((img) => img.addEventListener('click', () => {
      openLightbox(r.photos[Number(img.getAttribute('data-lightbox'))]);
    }));

    const delBtn = document.getElementById('rec-delete');
    if (delBtn) {
      delBtn.addEventListener('click', async () => {
        if (!confirm('Удалить запись безвозвратно?')) return;
        await DB.del('records', r.id);
        state.records = state.records.filter((x) => x.id !== r.id);
        toast('Запись удалена');
        window.location.hash = '#/journal';
      });
    }

    if (r.status !== 'fixed') {
      timerId = setInterval(() => {
        const el = document.getElementById('rec-timer');
        if (el) el.textContent = fmtDuration(Date.now() - r.createdAt);
      }, 1000);
    }
  }

  async function saveRecordSolution(id) {
    const r = state.records.find((x) => x.id === id);
    if (!r) return;
    const ta = document.getElementById('rec-solution');
    if (!ta) return;
    const text = ta.value.trim();
    if (text === (r.solution || '')) { toast('Без изменений'); return; }
    r.solution = text;
    r.updatedAt = Date.now();
    r.history = r.history || [];
    r.history.push({ at: Date.now(), text: 'Изменено: «Что сделано»' });
    await DB.put('records', r);
    toast('Сохранено');
    renderRecord(id);
  }

  async function changeRecordStatus(id, status) {
    if (!canResolve()) return;
    const r = state.records.find((x) => x.id === id);
    if (!r) return;
    const ta = document.getElementById('rec-solution');
    const solText = ta ? ta.value.trim() : null;
    if (status === 'fixed' && ui.role === 'executor') {
      const cur = solText != null ? solText : (r.solution || '');
      if (!cur) {
        toast('Опишите, что сделано, чтобы заработало');
        focusField('rec-solution');
        return;
      }
    }
    const now = Date.now();
    if (solText != null && solText !== (r.solution || '')) {
      r.solution = solText;
    }
    r.status = status;
    r.fixedAt = status === 'fixed' ? now : null;
    r.updatedAt = now;
    r.history = r.history || [];
    r.history.push({ at: now, text: 'Статус: ' + (STATUS_LABEL[status] || status) });
    await DB.put('records', r);
    toast('Статус: ' + (STATUS_LABEL[status] || status));
    renderRecord(id);
  }

  /* ---------- Шкафы ---------- */
  function renderCabinets() {
    setActiveNav('cabinets');
    setSub('Шкафы', String(state.cabinets.length));
    const adm = isAdmin();
    const actionsHtml = adm
      ? `<div class="actions-row">
          <button type="button" class="btn btn-primary" id="cab-add-toggle">${ic('plus')}Шкаф</button>
          <a class="btn" href="#/sections">${ic('layers')}Участки</a>
          <button type="button" class="btn" id="cab-scan">${ic('qr')}По QR</button>
        </div>`
      : `<button type="button" class="btn btn-soft btn-block" id="cab-scan">${ic('qr')}Найти шкаф по QR</button>`;
    app.innerHTML = `
      <section class="screen">
        <div class="search-box">
          ${ic('search')}
          <input id="cab-search" type="search" placeholder="Поиск: шкаф, участок, место…" value="${esc(ui.cabinets.q)}" aria-label="Поиск шкафа">
        </div>
        ${actionsHtml}
        <div id="cab-add-form"></div>
        <div id="cab-list"></div>
      </section>`;

    if (adm && ui.cabinets.showAdd) renderCabinetAddForm();
    renderCabinetList();

    document.getElementById('cab-search').addEventListener('input', (e) => {
      ui.cabinets.q = e.target.value;
      renderCabinetList();
    });
    const addToggle = document.getElementById('cab-add-toggle');
    if (addToggle) {
      addToggle.addEventListener('click', () => {
        ui.cabinets.showAdd = !ui.cabinets.showAdd;
        renderCabinets();
      });
    }
    document.getElementById('cab-scan').addEventListener('click', () => startScan());
  }

  function renderCabinetList() {
    const el = document.getElementById('cab-list');
    if (!el) return;
    if (!state.cabinets.length) {
      el.innerHTML = emptyState('box', 'Шкафов пока нет', isAdmin()
        ? 'Нажмите «+ Шкаф», чтобы добавить первый.'
        : 'Список шкафов появится, когда администратор их добавит.');
      return;
    }
    const q = ui.cabinets.q.trim().toLowerCase();
    const cabs = state.cabinets.filter((c) => {
      if (!q) return true;
      const sec = state.sections.find((s) => s.id === c.sectionId);
      const hay = [c.code, c.location, c.note, sec ? sec.name : ''].join(' ').toLowerCase();
      return hay.indexOf(q) !== -1;
    });
    if (!cabs.length) {
      el.innerHTML = emptyState('search', 'Ничего не найдено', 'Попробуйте изменить запрос.');
      return;
    }

    const groups = state.sections.map((s) => ({ id: s.id, name: s.name, cab: [] }));
    groups.push({ id: '__none', name: 'Без участка', cab: [] });
    cabs.forEach((c) => {
      const g = groups.find((x) => x.id === c.sectionId) || groups[groups.length - 1];
      g.cab.push(c);
    });

    let html = '';
    groups.forEach((g) => {
      if (!g.cab.length) return;
      g.cab.sort((a, b) => a.code.localeCompare(b.code, 'ru'));
      html += `<div class="section-title">${esc(g.name)} <span class="muted">· ${g.cab.length}</span></div>`;
      g.cab.forEach((c) => {
        const openCount = state.records.filter((r) => r.cabinetId === c.id && r.status !== 'fixed').length;
        html += `
          <a class="card cab-card" href="#/cabinet/${esc(c.id)}">
            <div class="cab-main">
              <div class="record-title">${esc(c.code)}${openCount ? ` <span class="badge st-open">открыто: ${openCount}</span>` : ''}</div>
              <div class="record-loc">${ic('map-pin', 'ic-sm')}<span>${esc(c.location)}</span></div>
            </div>
            ${ic('chevron', 'cab-chevron')}
          </a>`;
      });
    });
    el.innerHTML = html;
  }

  function renderCabinetAddForm() {
    const el = document.getElementById('cab-add-form');
    if (!el) return;
    const secOpts = ['<option value="">— участок —</option>']
      .concat(state.sections.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`))
      .join('');
    el.innerHTML = `
      <form class="card form-grid" id="cab-add-form-el">
        <div class="section-title">Новый шкаф</div>
        <label class="field"><span>Участок *</span><select id="c-section">${secOpts}</select></label>
        <label class="field"><span>Обозначение *</span><input id="c-code" type="text" placeholder="Например: ЩС-12"></label>
        <label class="field"><span>Место установки *</span><input id="c-location" type="text" placeholder="Например: 2 этаж, у входа в щитовую"></label>
        <label class="field"><span>Примечание</span><input id="c-note" type="text" placeholder="Необязательно"></label>
        <button type="submit" class="btn btn-primary btn-block">Добавить шкаф</button>
      </form>`;

    document.getElementById('cab-add-form-el').addEventListener('submit', async (e) => {
      e.preventDefault();
      const secId = document.getElementById('c-section').value;
      const code = document.getElementById('c-code').value.trim();
      const loc = document.getElementById('c-location').value.trim();
      if (!secId) { toast('Выберите участок'); return; }
      if (!code) { toast('Укажите обозначение шкафа'); focusField('c-code'); return; }
      if (!loc) { toast('Укажите место установки шкафа'); focusField('c-location'); return; }
      const cab = {
        id: uid(), code: code, sectionId: secId, location: loc,
        note: document.getElementById('c-note').value.trim(), qrToken: genToken()
      };
      await DB.put('cabinets', cab);
      state.cabinets.push(cab);
      ui.cabinets.showAdd = false;
      toast('Шкаф «' + code + '» добавлен');
      renderCabinets();
    });
  }

  /* ---------- Участки: управление (список, редактирование, удаление) ---------- */
  function renderSections() {
    setActiveNav('cabinets');
    setSub('Участки', String(state.sections.length));
    if (!isAdmin()) {
      app.innerHTML = `<section class="screen"><a class="back-link" href="#/cabinets">${ic('arrow-left', 'ic-sm')}Шкафы</a>${emptyState('shield', 'Только для администратора', 'Управление участками доступно в режиме администратора.')}</section>`;
      return;
    }
    app.innerHTML = `
      <section class="screen">
        <a class="back-link" href="#/cabinets">${ic('arrow-left', 'ic-sm')}Шкафы</a>
        <button type="button" class="btn btn-primary" id="sec-add-toggle">${ic('plus')}Участок</button>
        <div id="sec-add-form"></div>
        <div id="sec-list"></div>
      </section>`;

    if (ui.sections.addOpen) renderSectionAddForm();
    renderSectionList();

    document.getElementById('sec-add-toggle').addEventListener('click', () => {
      ui.sections.addOpen = !ui.sections.addOpen;
      ui.sections.editId = null;
      renderSections();
    });
  }

  function renderSectionAddForm() {
    const el = document.getElementById('sec-add-form');
    if (!el) return;
    el.innerHTML = `
      <form class="card form-grid" id="sec-add-form-el">
        <div class="section-title">Новый участок</div>
        <label class="field"><span>Название *</span><input id="sn-name" type="text" placeholder="Например: Цех №2 — упаковка"></label>
        <div class="row-2">
          <label class="field"><span>Код</span><input id="sn-code" type="text" placeholder="Необязательно"></label>
          <label class="field"><span>Ответственный</span><input id="sn-resp" type="text" placeholder="Необязательно"></label>
        </div>
        <button type="submit" class="btn btn-primary btn-block">Добавить участок</button>
      </form>`;
    document.getElementById('sec-add-form-el').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = document.getElementById('sn-name').value.trim();
      if (!name) { toast('Укажите название участка'); focusField('sn-name'); return; }
      const sec = {
        id: uid(),
        name: name,
        code: document.getElementById('sn-code').value.trim(),
        responsible: document.getElementById('sn-resp').value.trim(),
        active: true
      };
      await DB.put('sections', sec);
      state.sections.push(sec);
      sortSections();
      ui.sections.addOpen = false;
      toast('Участок «' + name + '» добавлен');
      renderSections();
    });
  }

  function renderSectionList() {
    const el = document.getElementById('sec-list');
    if (!el) return;
    if (!state.sections.length) {
      el.innerHTML = emptyState('layers', 'Участков пока нет', 'Нажмите «+ Участок», чтобы добавить первый.');
      return;
    }
    const editId = ui.sections.editId;
    el.innerHTML = state.sections.map((s) => {
      const cabCount = state.cabinets.filter((c) => c.sectionId === s.id).length;
      const recCount = state.records.filter((r) => r.sectionId === s.id).length;
      if (editId === s.id) {
        return `
        <div class="card">
          <form class="form-grid" data-sec-edit-form="${esc(s.id)}">
            <div class="section-title">Редактирование участка</div>
            <label class="field"><span>Название *</span><input id="se-name" type="text" value="${esc(s.name)}"></label>
            <div class="row-2">
              <label class="field"><span>Код</span><input id="se-code" type="text" value="${esc(s.code || '')}"></label>
              <label class="field"><span>Ответственный</span><input id="se-resp" type="text" value="${esc(s.responsible || '')}"></label>
            </div>
            <div class="row-2">
              <button type="submit" class="btn btn-primary">Сохранить</button>
              <button type="button" class="btn" data-sec-edit-cancel="1">Отмена</button>
            </div>
          </form>
        </div>`;
      }
      return `
      <div class="card">
        <div class="record-title">${esc(s.name)}${s.code ? ` <span class="muted">· ${esc(s.code)}</span>` : ''}</div>
        ${s.responsible ? `<div class="record-loc">Ответственный: ${esc(s.responsible)}</div>` : ''}
        <div class="record-loc">Шкафов: ${cabCount} · Записей журнала: ${recCount}</div>
        <div class="status-actions">
          <button type="button" class="btn btn-sm" data-sec-edit="${esc(s.id)}">${ic('pencil')}Изменить</button>
          <button type="button" class="btn btn-sm btn-danger" data-sec-del="${esc(s.id)}">${ic('trash')}Удалить</button>
        </div>
      </div>`;
    }).join('');

    el.querySelectorAll('[data-sec-edit]').forEach((b) => b.addEventListener('click', () => {
      ui.sections.addOpen = false;
      ui.sections.editId = b.getAttribute('data-sec-edit');
      renderSections();
    }));
    el.querySelectorAll('[data-sec-edit-cancel]').forEach((b) => b.addEventListener('click', () => {
      ui.sections.editId = null;
      renderSections();
    }));
    el.querySelectorAll('[data-sec-del]').forEach((b) => b.addEventListener('click', () => {
      deleteSection(b.getAttribute('data-sec-del'));
    }));
    el.querySelectorAll('[data-sec-edit-form]').forEach((form) => form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      await saveSectionEdit(form.getAttribute('data-sec-edit-form'), {
        name: document.getElementById('se-name').value.trim(),
        code: document.getElementById('se-code').value.trim(),
        responsible: document.getElementById('se-resp').value.trim()
      });
    }));
  }

  async function saveSectionEdit(id, data) {
    const sec = state.sections.find((s) => s.id === id);
    if (!sec) return;
    if (!data.name) { toast('Укажите название участка'); focusField('se-name'); return; }
    const oldName = sec.name;
    sec.name = data.name;
    sec.code = data.code;
    sec.responsible = data.responsible;
    await DB.put('sections', sec);
    if (oldName !== sec.name) {
      /* обновляем название участка в уже созданных записях журнала */
      const recs = state.records.filter((r) => r.sectionId === id && r.sectionName !== sec.name);
      for (const r of recs) {
        r.sectionName = sec.name;
        r.updatedAt = Date.now();
        await DB.put('records', r);
      }
    }
    ui.sections.editId = null;
    toast('Участок сохранён');
    renderSections();
  }

  async function deleteSection(id) {
    if (!isAdmin()) return;
    const sec = state.sections.find((s) => s.id === id);
    if (!sec) return;
    const cabs = state.cabinets.filter((c) => c.sectionId === id);
    const cabIds = cabs.map((c) => c.id);
    const recs = state.records.filter((r) => r.sectionId === id || cabIds.indexOf(r.cabinetId) !== -1);
    let msg = 'Удалить участок «' + sec.name + '»?';
    if (cabs.length || recs.length) {
      msg += '\nВместе с ним будут удалены: шкафы — ' + cabs.length + ', записи журнала — ' + recs.length + '.\nЭто действие необратимо.';
    }
    if (!confirm(msg)) return;

    for (const r of recs) await DB.del('records', r.id);
    for (const c of cabs) {
      await DB.del('cabinets', c.id);
      delete ui.cabinetEdit[c.id];
    }
    await DB.del('sections', id);

    state.records = state.records.filter((r) => recs.indexOf(r) === -1);
    state.cabinets = state.cabinets.filter((c) => c.sectionId !== id);
    state.sections = state.sections.filter((s) => s.id !== id);

    if (ui.journal.sectionId === id) ui.journal.sectionId = '';
    if (cabIds.indexOf(ui.journal.cabinetId) !== -1) ui.journal.cabinetId = '';
    if (ui.sections.editId === id) ui.sections.editId = null;
    ui.add = null;

    toast('Участок «' + sec.name + '» удалён');
    renderSections();
  }


  /* ---------- Карточка шкафа ---------- */
  function renderCabinet(id) {
    setActiveNav('cabinets');
    const c = state.cabinets.find((x) => x.id === id);
    if (!c) {
      app.innerHTML = `<section class="screen"><a class="back-link" href="#/cabinets">${ic('arrow-left', 'ic-sm')}Шкафы</a>${emptyState('box', 'Шкаф не найден')}</section>`;
      return;
    }
    const sec = state.sections.find((s) => s.id === c.sectionId);
    setSub('Шкаф', c.code);
    const recs = state.records.filter((r) => r.cabinetId === c.id).sort((a, b) => b.createdAt - a.createdAt);
    const secOpts = state.sections.map((s) =>
      `<option value="${esc(s.id)}"${s.id === c.sectionId ? ' selected' : ''}>${esc(s.name)}</option>`).join('');
    const editing = isAdmin() && !!ui.cabinetEdit[id];

    app.innerHTML = `
      <section class="screen">
        <a class="back-link" href="#/cabinets">${ic('arrow-left', 'ic-sm')}Шкафы</a>

        <div class="card">
          <div class="rec-detail-title">${esc(c.code)}</div>
          <div class="meta-list">
            <div class="meta-row"><span class="k">Участок</span><span>${esc(sec ? sec.name : '—')}</span></div>
            <div class="meta-row"><span class="k">Место установки</span><span>${esc(c.location)}</span></div>
            ${c.note ? `<div class="meta-row"><span class="k">Примечание</span><span>${esc(c.note)}</span></div>` : ''}
          </div>
        </div>

        <div class="card qr-box">
          <div class="section-title">QR-наклейка на шкаф</div>
          <canvas id="qr-canvas"></canvas>
          <div class="qr-token">${esc(c.qrToken || '')}</div>
          <div class="hint qr-hint">Наведите камеру iPhone/Android на QR — откроется форма записи для этого шкафа. В приложении «По QR» код можно ввести вручную.</div>
          <div class="${isAdmin() ? 'row-2' : ''}">
            <button type="button" class="btn btn-sm${isAdmin() ? '' : ' btn-block'}" id="qr-print" title="Печать наклейки">${ic('printer')}Печать</button>
            ${isAdmin() ? `<button type="button" class="btn btn-sm" id="cab-edit-toggle">${ic('pencil')}Изменить</button>` : ''}
          </div>
        </div>

        ${editing ? `
        <form class="card form-grid" id="cab-edit-form">
          <div class="section-title">Редактирование шкафа</div>
          <label class="field"><span>Участок</span><select id="ce-section">${secOpts}</select></label>
          <label class="field"><span>Обозначение</span><input id="ce-code" type="text" value="${esc(c.code)}"></label>
          <label class="field"><span>Место установки</span><input id="ce-location" type="text" value="${esc(c.location)}"></label>
          <label class="field"><span>Примечание</span><input id="ce-note" type="text" value="${esc(c.note || '')}"></label>
          <button type="submit" class="btn btn-primary btn-block">Сохранить</button>
        </form>` : ''}

        <a class="btn btn-primary btn-block" href="#/add?cab=${esc(c.id)}">${ic('plus')}Записать аварию или неисправность</a>

        <div class="section-title">История по шкафу <span class="muted">· ${recs.length}</span></div>
        ${recs.length ? recs.map(recordCardHtml).join('') : emptyState('clipboard', 'Записей по этому шкафу нет')}

        ${isAdmin() ? `<button type="button" class="btn btn-danger btn-block" id="cab-delete">${ic('trash')}Удалить шкаф</button>` : ''}
      </section>`;

    const canvas = document.getElementById('qr-canvas');
    try {
      FJQR.toCanvas(canvas, cabinetQrText(c), { quiet: 4, scale: 8 });
    } catch (err) {
      console.warn('QR:', err);
    }

    document.getElementById('qr-print').addEventListener('click', () => printCabinetLabel(c, sec, canvas));
    const editToggle = document.getElementById('cab-edit-toggle');
    if (editToggle) {
      editToggle.addEventListener('click', () => {
        ui.cabinetEdit[id] = !ui.cabinetEdit[id];
        renderCabinet(id);
      });
    }
    const cabDel = document.getElementById('cab-delete');
    if (cabDel) cabDel.addEventListener('click', () => deleteCabinet(c.id));

    const editForm = document.getElementById('cab-edit-form');
    if (editForm) {
      editForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const code = document.getElementById('ce-code').value.trim();
        const loc = document.getElementById('ce-location').value.trim();
        if (!code) { toast('Укажите обозначение'); return; }
        if (!loc) { toast('Укажите место установки'); return; }
        const oldLocation = c.location;
        c.code = code;
        c.location = loc;
        c.sectionId = document.getElementById('ce-section').value;
        c.note = document.getElementById('ce-note').value.trim();
        c.qrToken = c.qrToken || genToken();
        await DB.put('cabinets', c);
        await propagateCabinetEdit(c, oldLocation);
        ui.cabinetEdit[id] = false;
        toast('Шкаф сохранён');
        renderCabinet(id);
      });
    }
  }

  /* Рисует текст с переносами по ширине; возвращает Y после последней строки */
  function wrapCanvasText(ctx, text, cx, y, maxWidth, lineH) {
    const words = String(text || '').split(/\s+/).filter(Boolean);
    if (!words.length) return y;
    let line = '';
    for (let i = 0; i < words.length; i++) {
      const test = line ? line + ' ' + words[i] : words[i];
      if (ctx.measureText(test).width > maxWidth && line) {
        ctx.fillText(line, cx, y);
        y += lineH;
        line = words[i];
      } else {
        line = test;
      }
    }
    if (line) { ctx.fillText(line, cx, y); y += lineH; }
    return y;
  }

  /* Картинка наклейки (QR + подписи) — для печати/«Поделиться» на iPhone */
  function buildLabelCanvas(cabinet, section, qrCanvas) {
    const W = 640, H = 920;
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    try {
      ctx.imageSmoothingEnabled = false;
      const qrSize = 440;
      ctx.drawImage(qrCanvas, (W - qrSize) / 2, 46, qrSize, qrSize);
    } catch (e) { /* ignore */ }
    ctx.textAlign = 'center';
    ctx.fillStyle = '#000000';
    ctx.font = '700 72px Arial, sans-serif';
    ctx.fillText(String(cabinet.code || ''), W / 2, 570);
    ctx.fillStyle = '#333333';
    ctx.font = '400 30px Arial, sans-serif';
    let y = wrapCanvasText(ctx, section ? section.name : '', W / 2, 618, W - 60, 36);
    ctx.font = '400 26px Arial, sans-serif';
    y = wrapCanvasText(ctx, cabinet.location || '', W / 2, y + 4, W - 60, 32);
    y += 14;
    ctx.fillStyle = '#555555';
    ctx.font = '400 26px ui-monospace, Menlo, Consolas, monospace';
    ctx.fillText(String(cabinet.qrToken || ''), W / 2, y);
    ctx.font = '400 20px Arial, sans-serif';
    wrapCanvasText(ctx, 'Наведите камеру телефона на QR — откроется форма записи для этого шкафа.', W / 2, y + 44, W - 80, 26);
    return cv;
  }

  function canvasToBlob(canvas) {
    return new Promise((resolve) => {
      try {
        if (canvas.toBlob) {
          canvas.toBlob((b) => resolve(b), 'image/png');
          return;
        }
      } catch (e) { /* ignore */ }
      resolve(null);
    });
  }

  /* Печать наклейки. На iPhone в режиме «на Домой» window.print() не работает —
     отдаём картинку наклейки в меню «Поделиться» (там «Печать» / AirPrint),
     а если меню недоступно — показываем картинку (долгое нажатие → «Поделиться»). */
  async function printCabinetLabel(cabinet, section, canvas) {
    if (isIOS()) {
      const label = buildLabelCanvas(cabinet, section, canvas);
      const blob = await canvasToBlob(label);
      if (blob) {
        try {
          const file = new File([blob], 'qr-' + (cabinet.code || 'cabinet') + '.png', { type: 'image/png' });
          if (navigator.canShare && navigator.canShare({ files: [file] })) {
            await navigator.share({ files: [file], title: 'Наклейка ' + (cabinet.code || '') });
            return;
          }
        } catch (err) {
          if (err && err.name === 'AbortError') return; /* пользователь закрыл меню */
        }
      }
      document.getElementById('lightbox-img').src = label.toDataURL('image/png');
      document.getElementById('lightbox').classList.add('open');
      toast('Нажмите и удерживайте картинку → «Поделиться» → «Печать»');
      return;
    }
    const area = document.getElementById('print-area');
    area.innerHTML = `
      <div class="print-label">
        <img src="${canvas.toDataURL('image/png')}" alt="QR">
        <div class="p-code">${esc(cabinet.code)}</div>
        <div class="p-sec">${esc(section ? section.name : '')}</div>
        <div class="p-loc">${esc(cabinet.location)}</div>
        <div class="p-token">${esc(cabinet.qrToken || '')}</div>
        <div class="p-hint">Наведите камеру телефона на QR — откроется форма записи для этого шкафа.</div>
      </div>`;
    window.print();
  }

  /* Обновляет снимки участка/обозначения/места в записях после правки шкафа */
  async function propagateCabinetEdit(cabinet, oldLocation) {
    const sec = state.sections.find((s) => s.id === cabinet.sectionId);
    const recs = state.records.filter((r) => r.cabinetId === cabinet.id);
    for (const r of recs) {
      let changed = false;
      if (r.cabinetCode !== cabinet.code) {
        r.cabinetCode = cabinet.code;
        changed = true;
      }
      if (r.sectionId !== cabinet.sectionId) {
        r.sectionId = cabinet.sectionId;
        r.sectionName = sec ? sec.name : '';
        changed = true;
      }
      if (r.location === oldLocation && r.location !== cabinet.location) {
        r.location = cabinet.location;
        changed = true;
      }
      if (changed) {
        r.updatedAt = Date.now();
        await DB.put('records', r);
      }
    }
  }

  async function deleteCabinet(id) {
    if (!isAdmin()) return;
    const c = state.cabinets.find((x) => x.id === id);
    if (!c) return;
    const recs = state.records.filter((r) => r.cabinetId === id);
    let msg = 'Удалить шкаф «' + c.code + '»?';
    if (recs.length) {
      msg += '\nВместе со шкафом будут удалены записи журнала по нему: ' + recs.length + '.\nЭто действие необратимо.';
    }
    if (!confirm(msg)) return;

    for (const r of recs) await DB.del('records', r.id);
    await DB.del('cabinets', id);

    state.records = state.records.filter((r) => r.cabinetId !== id);
    state.cabinets = state.cabinets.filter((x) => x.id !== id);
    delete ui.cabinetEdit[id];
    if (ui.journal.cabinetId === id) ui.journal.cabinetId = '';
    ui.add = null;

    toast('Шкаф «' + c.code + '» удалён');
    window.location.hash = '#/cabinets';
  }

  /* ---------- Сводка ---------- */
  function syncStatusText(st) {
    if (!st || !st.configured) return 'Не настроена. Администратор указывает адрес веб-приложения и код синхронизации.';
    if (st.phase === 'syncing') return 'Синхронизация…';
    if (st.phase === 'error') {
      let s = 'Ошибка: ' + (st.lastError || 'нет связи');
      if (st.pending) s += ' · ждут отправки: ' + st.pending;
      return s;
    }
    let s = st.lastAt
      ? 'Синхронизировано: ' + fmtDateTime(st.lastAt) + ' · отправлено ' + st.sent + ', получено ' + st.recv
      : 'Ещё не синхронизировано';
    const rl = syncRoleLabel(st.role);
    if (rl) s += ' · ключ: ' + rl + (st.name && st.name !== rl ? ' — ' + st.name : '');
    if (st.pending) s += ' · ждут отправки: ' + st.pending;
    return s;
  }

  function syncRoleLabel(role) {
    if (role === 'admin') return 'Администратор';
    if (role === 'executor') return 'Исполнитель';
    if (role === 'operator') return 'Мастер цеха';
    return '';
  }

  function syncCardHtml() {
    if (!window.Sync) return '';
    const cfg = Sync.getConfig();
    const st = Sync.getStatus();
    const admin = isAdmin();
    return `
        <div class="card form-grid" id="sync-card">
          <div class="section-title">${ic('cloud', 'ic-sm')}Синхронизация с Google Таблицей</div>
          <div class="hint" id="sync-status-line">${esc(syncStatusText(st))}</div>
          ${admin ? `
          <label class="field"><span>Адрес веб-приложения (URL)</span>
            <input id="sync-url" type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://script.google.com/macros/s/…/exec" value="${esc(cfg.url)}">
          </label>
          <label class="field"><span>Код синхронизации</span>
            <input id="sync-code" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Код из настроек скрипта" value="${esc(cfg.code)}">
          </label>
          <button type="button" class="btn btn-primary" id="btn-sync-save">${ic('save')}Сохранить настройки</button>` : ''}
          <button type="button" class="btn" id="btn-sync-now"${st.configured ? '' : ' disabled'}>${ic('refresh')}Синхронизировать сейчас</button>
          <div class="hint">Общая база хранится в вашей Google Таблице. Права устройства определяет его ключ: ключи ролей — на листе _keys таблицы (admin / executor / operator). Фото остаются на устройстве, где сделаны.</div>
        </div>`;
  }

  async function doManualSync() {
    if (!window.Sync) return;
    if (!Sync.isConfigured()) { toast('Сначала укажите адрес и код синхронизации'); return; }
    try {
      const res = await Sync.syncNow();
      if (res.rejected) {
        toast('Синхронизировано, но отклонено изменений: ' + res.rejected + ' — недостаточно прав ключа');
      } else {
        toast('Синхронизировано: отправлено ' + res.sent + ', получено ' + res.recv);
      }
    } catch (err) {
      toast('Синхронизация: ' + ((err && err.message) ? err.message : 'ошибка'));
    }
  }

  function onSyncStatus(st) {
    const btn = document.getElementById('sync-indicator');
    if (btn) {
      btn.style.display = st.configured ? '' : 'none';
      btn.classList.toggle('sync-busy', st.configured && st.phase === 'syncing');
      btn.classList.toggle('sync-err', st.configured && st.phase === 'error');
      btn.classList.toggle('sync-ok', st.configured && st.phase === 'ok');
      btn.innerHTML = ic(!st.configured ? 'cloud' : (st.phase === 'syncing' ? 'refresh' : (st.phase === 'error' ? 'cloud-off' : 'cloud')));
      const label = 'Синхронизация: ' + syncStatusText(st);
      btn.title = label;
      btn.setAttribute('aria-label', label);
    }
    const line = document.getElementById('sync-status-line');
    if (line) line.textContent = syncStatusText(st);
    const nowBtn = document.getElementById('btn-sync-now');
    if (nowBtn) nowBtn.disabled = !st.configured;
  }

  /* После синхронизации: перечитать базу и обновить текущий экран.
     Экран не перерисовываем, если пользователь прямо сейчас что-то набирает. */
  function canAutoRerender() {
    const ae = document.activeElement;
    if (ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) && app.contains(ae)) return false;
    const r = parseRoute();
    const page = r.parts[0] || 'journal';
    if (page === 'journal' || page === 'summary' || page === 'cabinets' || page === 'add') return true;
    if (page === 'record') {
      const sol = document.getElementById('rec-solution');
      const rec = state.records.find((x) => x.id === r.parts[1]);
      if (sol && rec && sol.value !== (rec.solution || '')) return false;
      const ci = document.getElementById('comment-input');
      if (ci && ci.value.trim()) return false;
      return true;
    }
    return false; // sections, cabinet — формы редактирования без сохранения состояния
  }

  function initSync() {
    if (!window.Sync) return;
    Sync.onStatus(onSyncStatus);
    Sync.onData(async () => {
      await reloadAll();
      if (!canAutoRerender()) return;
      const y = window.scrollY;
      onRoute();
      window.scrollTo(0, y);
    });
    Sync.start();
    onSyncStatus(Sync.getStatus());
  }

  function renderSummary() {
    setActiveNav('summary');
    setSub('Сводка', fmtDate(Date.now()));
    const recs = state.records;
    const open = recs.filter((r) => r.status === 'open');
    const prog = recs.filter((r) => r.status === 'in_progress');
    const fixed = recs.filter((r) => r.status === 'fixed');
    const durs = fixed.filter((r) => r.fixedAt).map((r) => r.fixedAt - r.createdAt);
    const avg = durs.length ? durs.reduce((a, b) => a + b, 0) / durs.length : 0;

    const rows = state.sections.map((s) => {
      const sr = recs.filter((r) => r.sectionId === s.id);
      const act = sr.filter((r) => r.status !== 'fixed').length;
      const fix = sr.filter((r) => r.status === 'fixed').length;
      const sd = sr.filter((r) => r.status === 'fixed' && r.fixedAt).map((r) => r.fixedAt - r.createdAt);
      const sAvg = sd.length ? fmtDuration(sd.reduce((a, b) => a + b, 0) / sd.length) : '—';
      return `<tr><td>${esc(s.name)}</td><td class="num">${act}</td><td class="num">${fix}</td><td class="num">${sAvg}</td></tr>`;
    }).join('');

    app.innerHTML = `
      <section class="screen">
        <div class="stats-grid">
          <div class="stat danger"><div class="num">${open.length}</div><div class="lbl">Открыто</div></div>
          <div class="stat warn"><div class="num">${prog.length}</div><div class="lbl">В работе</div></div>
          <div class="stat ok"><div class="num">${fixed.length}</div><div class="lbl">Устранено</div></div>
          <div class="stat"><div class="num">${avg ? fmtDuration(avg) : '—'}</div><div class="lbl">Среднее время устранения</div></div>
        </div>

        <div class="card">
          <div class="section-title">По участкам</div>
          ${state.sections.length ? `
          <div class="table-wrap">
            <table class="sec-table">
              <thead><tr><th>Участок</th><th class="num">Актив.</th><th class="num">Устран.</th><th class="num">Ср. время</th></tr></thead>
              <tbody>${rows}</tbody>
            </table>
          </div>` : '<div class="hint">Участков пока нет.</div>'}
        </div>

        ${isAdmin() ? `
        <div class="card form-grid">
          <div class="section-title">Данные и отчёты</div>
          <button type="button" class="btn" id="btn-csv">${ic('sheet')}Экспорт CSV (для Excel)</button>
          <button type="button" class="btn" id="btn-backup">${ic('save')}Резервная копия (JSON)</button>
          <button type="button" class="btn" id="btn-import">${ic('upload')}Импорт из JSON</button>
          <input type="file" id="import-input" accept="application/json,.json" hidden>
          <div class="hint">Данные хранятся на этом устройстве; для переноса на другой телефон используйте резервную копию или синхронизацию с Google Таблицей (ниже).</div>
        </div>` : ''}

        ${syncCardHtml()}

        <div class="card">
          <div class="section-title">Установка на телефон</div>
          <div class="hint">Откройте страницу в браузере телефона → меню → «Установить приложение» или «На экран „Домой“». После установки приложение работает без интернета.</div>
        </div>
      </section>`;

    if (isAdmin()) {
      document.getElementById('btn-csv').addEventListener('click', exportCsv);
      document.getElementById('btn-backup').addEventListener('click', exportBackup);
      document.getElementById('btn-import').addEventListener('click', () => document.getElementById('import-input').click());
      document.getElementById('import-input').addEventListener('change', importBackup);
      const syncSave = document.getElementById('btn-sync-save');
      if (syncSave) syncSave.addEventListener('click', () => {
        const url = (document.getElementById('sync-url').value || '').trim();
        const code = (document.getElementById('sync-code').value || '').trim();
        if (!url || !code) { toast('Укажите адрес веб-приложения и код синхронизации'); return; }
        Sync.setConfig(url, code);
        toast('Настройки синхронизации сохранены');
        doManualSync();
      });
    }
    const syncNowBtn = document.getElementById('btn-sync-now');
    if (syncNowBtn) syncNowBtn.addEventListener('click', doManualSync);
  }

  /* ---------- Экспорт / импорт ---------- */
  function csvCell(v) {
    return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  }

  function exportCsv() {
    const header = ['Дата/время', 'Участок', 'Шкаф', 'Место установки', 'Тип', 'Критичность', 'Статус', 'Описание', 'Что сделано', 'Автор', 'Устранено', 'Время устранения, мин', 'Комментарии'];
    const rows = [header];
    state.records.slice().sort((a, b) => a.createdAt - b.createdAt).forEach((r) => {
      rows.push([
        fmtDateTime(r.createdAt), r.sectionName, r.cabinetCode, r.location,
        TYPE_LABEL[r.type] || r.type, SEV_LABEL[r.severity] || r.severity, STATUS_LABEL[r.status] || r.status,
        r.description || '', r.solution || '', r.author || '',
        r.fixedAt ? fmtDateTime(r.fixedAt) : '',
        r.fixedAt ? String(Math.round((r.fixedAt - r.createdAt) / 60000)) : '',
        (r.comments || []).map((c) => `${fmtDateTime(c.at)} ${c.author || ''}: ${c.text}`).join(' | ')
      ]);
    });
    const csv = '\uFEFF' + rows.map((row) => row.map(csvCell).join(';')).join('\r\n');
    downloadFile(csv, 'journal-' + dateStamp() + '.csv', 'text/csv;charset=utf-8');
    toast('CSV-файл сформирован');
  }

  function exportBackup() {
    const data = {
      app: 'fault-journal', version: 1, exportedAt: new Date().toISOString(),
      sections: state.sections, cabinets: state.cabinets, records: state.records
    };
    downloadFile(JSON.stringify(data, null, 2), 'journal-backup-' + dateStamp() + '.json', 'application/json');
    toast('Резервная копия сохранена');
  }

  async function importBackup(e) {
    if (!isAdmin()) return;
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      if (!data || !Array.isArray(data.records)) throw new Error('Неверный формат файла');
      const sections = Array.isArray(data.sections) ? data.sections : [];
      const cabinets = Array.isArray(data.cabinets) ? data.cabinets : [];
      const records = data.records;
      const msg = 'Импортировать данные?\nУчастков: ' + sections.length
        + ', шкафов: ' + cabinets.length + ', записей: ' + records.length
        + '.\nЗаписи с совпадающими ID будут обновлены.';
      if (!confirm(msg)) return;
      for (const s of sections) await DB.put('sections', s);
      for (const c of cabinets) await DB.put('cabinets', c);
      for (const r of records) await DB.put('records', r);
      await reloadAll();
      toast('Импорт выполнен');
      renderSummary();
    } catch (err) {
      console.error(err);
      toast('Ошибка импорта: ' + err.message);
    }
  }

  /* ---------- Просмотр фото ---------- */
  function openLightbox(src) {
    if (!src) return;
    document.getElementById('lightbox-img').src = src;
    document.getElementById('lightbox').classList.add('open');
  }

  function closeLightbox() {
    document.getElementById('lightbox').classList.remove('open');
    document.getElementById('lightbox-img').src = '';
  }

  /* ---------- Сканер QR ----------
     Где есть BarcodeDetector (Chrome/Android и др.) — живая камера.
     Где его нет (iPhone/Safari) — окно с ручным вводом кода с наклейки и подсказкой
     отсканировать наклейку камерой телефона (она откроет ссылку из QR). */
  async function startScan() {
    if (scanStopper) { scanStopper(); scanStopper = null; }
    if (typeof window.BarcodeDetector !== 'function') {
      openQrManualSheet();
      return;
    }
    let detector;
    try {
      detector = new window.BarcodeDetector({ formats: ['qr_code'] });
    } catch (err) {
      toast('Сканер QR недоступен');
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast('Камера недоступна');
      return;
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    } catch (err) {
      toast('Нет доступа к камере');
      return;
    }
    const overlay = document.getElementById('scan-overlay');
    const video = document.getElementById('scan-video');
    video.srcObject = stream;
    try { await video.play(); } catch (err) { /* ignore */ }
    overlay.classList.add('open');

    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      overlay.classList.remove('open');
      stream.getTracks().forEach((t) => t.stop());
      video.srcObject = null;
      if (scanStopper === stop) scanStopper = null;
    };
    scanStopper = stop;

    const tick = async () => {
      if (stopped) return;
      try {
        const codes = await detector.detect(video);
        if (codes && codes.length) {
          const raw = String(codes[0].rawValue || '').trim();
          const cab = findCabinetByScan(raw);
          stop();
          if (cab) pickScannedCabinet(cab);
          else toast('Шкаф не найден: ' + raw.slice(0, 40));
          return;
        }
      } catch (err) { /* кадр не распознан — пробуем снова */ }
      setTimeout(tick, 250);
    };
    tick();
  }

  /* ---------- Ручной ввод кода наклейки (для браузеров без BarcodeDetector, напр. iPhone) ---------- */
  function closeQrManualSheet() {
    const ov = document.getElementById('qrman-overlay');
    if (ov) ov.classList.remove('open');
  }

  function openQrManualSheet() {
    const ov = document.getElementById('qrman-overlay');
    const sheet = document.getElementById('qrman-sheet');
    if (!ov || !sheet) return;
    sheet.innerHTML = `
      <div class="sheet-title">${ic('qr', 'ic-sm')}Поиск шкафа по QR</div>
      <div class="sheet-sub">Наведите камеру телефона (приложение «Камера») на QR-код наклейки и нажмите появившееся уведомление — откроется форма записи для этого шкафа. Или введите код с наклейки вручную:</div>
      <div class="form-grid">
        <label class="field"><span>Код с наклейки</span>
          <input id="qrman-input" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="FJ-XXXXXXXX"></label>
      </div>
      <div class="sheet-error" id="qrman-error"></div>
      <button type="button" class="btn btn-primary btn-block" id="qrman-ok">${ic('search')}Найти шкаф</button>
      <button type="button" class="btn btn-ghost btn-block" id="qrman-cancel">Отмена</button>`;
    ov.classList.add('open');
    const inp = document.getElementById('qrman-input');
    setTimeout(() => { try { inp.focus(); } catch (e) { /* ignore */ } }, 60);
    const submit = () => {
      const raw = (inp.value || '').trim();
      const errEl = document.getElementById('qrman-error');
      if (!raw) { if (errEl) errEl.textContent = 'Введите код с наклейки'; return; }
      const cab = findCabinetByScan(raw);
      if (!cab) { if (errEl) errEl.textContent = 'Шкаф с таким кодом не найден'; return; }
      closeQrManualSheet();
      pickScannedCabinet(cab);
    };
    document.getElementById('qrman-ok').addEventListener('click', submit);
    document.getElementById('qrman-cancel').addEventListener('click', closeQrManualSheet);
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
  }

  /* ---------- Инициализация ---------- */
  async function reloadAll() {
    const results = await Promise.all([
      DB.getAll('sections'), DB.getAll('cabinets'), DB.getAll('records')
    ]);
    state.sections = results[0] || [];
    state.cabinets = results[1] || [];
    state.records = results[2] || [];
    sortSections();
  }

  function sortSections() {
    state.sections.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'ru'));
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
    navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('SW:', err));
  }

  async function init() {
    initTheme();
    try {
      await DB.migrate();
      await DB.seedIfEmpty();
      await reloadAll();
    } catch (err) {
      console.error(err);
      toast('Ошибка загрузки данных: ' + err.message);
    }

    window.addEventListener('hashchange', onRoute);
    document.getElementById('theme-toggle').addEventListener('click', toggleTheme);
    document.getElementById('scan-close').addEventListener('click', () => {
      if (scanStopper) scanStopper();
    });
    const scanManual = document.getElementById('scan-manual');
    if (scanManual) scanManual.addEventListener('click', () => {
      if (scanStopper) scanStopper();
      openQrManualSheet();
    });
    document.getElementById('lightbox').addEventListener('click', closeLightbox);

    ui.role = getStoredRole();
    updateRoleButton();
    document.getElementById('role-toggle').addEventListener('click', () => openRoleSheet(false));

    const syncBtn = document.getElementById('sync-indicator');
    if (syncBtn) syncBtn.addEventListener('click', doManualSync);

    registerServiceWorker();
    onRoute();
    if (!ui.role) openRoleSheet(true);
    initSync();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }










})();

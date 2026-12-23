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
  const LS_PROFILE = 'fj_profile';

  /* ---------- Роли ----------
     Сотрудники (по старшинству): chief (Начальник цеха) > master (Мастер участка) > executor (Исполнитель).
     admin — один владелец, входит по логину и паролю. operator — старый код роли master (только
     для режима без синхронизации и старых данных). */
  const ROLE_LABEL = {
    chief: 'Начальник цеха', master: 'Мастер участка', executor: 'Исполнитель',
    operator: 'Мастер цеха', admin: 'Администратор'
  };
  const ROLE_ICON = { chief: 'users', master: 'clipboard', executor: 'wrench', operator: 'clipboard', admin: 'shield' };
  const ROLE_DESC = {
    chief: 'Создаю заявки, правлю записи и справочники, смотрю сводку',
    master: 'Создаю заявки о неисправностях, смотрю журнал',
    executor: 'Устраняю неисправности, отмечаю, что сделано',
    operator: 'Создаю заявки о неисправностях, смотрю журнал',
    admin: 'Полный доступ: удаление, люди, синхронизация'
  };
  const STAFF_ROLES = ['chief', 'master', 'executor'];
  function roleLabel(r) { return ROLE_LABEL[r] || r || '—'; }

  /* ---------- Состояние ---------- */
  const state = { sections: [], cabinets: [], records: [] };
  const ui = {
    journal: { status: 'active', sectionId: '', cabinetId: '', period: 'all', q: '' },
    add: null,
    cabinets: { q: '', showAdd: false },
    cabinetEdit: {},
    sections: { addOpen: false, editId: null },
    role: null,
    pendingInvite: null,
    newUser: null,
    nuRole: '',
    recEdit: {},
    users: { loading: false, error: '', users: null, keys: null }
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
    else if (page === 'join') renderJoin(r.query);
    else if (page === 'users') { ui.users = { loading: false, error: '', users: null, keys: null }; renderUsers(); }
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
      return (r === 'operator' || r === 'executor' || r === 'admin' || r === 'chief' || r === 'master') ? r : null;
    } catch (e) {
      return null;
    }
  }

  /* Профиль сотрудника: имя и участок (хранится в fj_profile, уходит на сервер в client) */
  function getProfile() {
    try {
      const p = JSON.parse(localStorage.getItem(LS_PROFILE) || '{}');
      return p && typeof p === 'object' ? p : {};
    } catch (e) {
      return {};
    }
  }
  function saveProfile(p) {
    try { localStorage.setItem(LS_PROFILE, JSON.stringify(p || {})); } catch (e) { /* ignore */ }
  }
  function profileName() { return String(getProfile().name || '').trim(); }
  function storedAuthor() {
    try { return localStorage.getItem(LS_AUTHOR) || ''; } catch (e) { return ''; }
  }

  /* Режим ключа: синхронизация настроена — роль определяется ключом доступа,
     ручной выбор роли и PIN не используются. Без синхронизации — прежний режим. */
  function keyMode() { return !!(window.Sync && Sync.isConfigured()); }

  /* Имена ключей, созданных setup() по умолчанию — это не имя человека:
     профиль из такого ключа не подставляем (пока сотрудник сам не укажет имя) */
  const DEFAULT_KEY_NAMES = ['Администратор', 'Исполнитель', 'Мастер цеха', 'Начальник цеха', 'Мастер участка'];
  let skewWarned = false;

  /* Аккаунт = личный ключ в _keys: если локальный профиль пуст, а сервер вернул
     имя/участок ключа — заполняем. После переустановки всё возвращается само. */
  function applyServerProfile(st) {
    if (!st || !st.configured) return;
    const p = getProfile();
    let changed = false;
    const nm = String(st.name || '').trim();
    const sec = String(st.section || '').trim();
    if (!p.name && nm && DEFAULT_KEY_NAMES.indexOf(nm) === -1) { p.name = nm; changed = true; }
    if (!p.sectionName && sec) { p.sectionName = sec; changed = true; }
    if (!changed) return;
    if (p.sectionName) {
      const s = state.sections.find((x) => x.name === p.sectionName);
      if (s) p.sectionId = s.id;
    }
    saveProfile(p);
    if (p.name) { try { localStorage.setItem(LS_AUTHOR, p.name); } catch (e) { /* ignore */ } }
    if (ui.add && p.name && !ui.add.author) ui.add.author = p.name;
  }

  /* Права ролей (дублируются проверкой на сервере — canApply в Code.gs):
     admin — всё, включая удаление записей/шкафов/участков и раздел «Люди»;
     chief (Начальник цеха) — правка любых записей, справочников, экспорт CSV; удалять нельзя;
     master (Мастер участка) — только новые заявки, дальше чтение;
     executor (Исполнитель) — новые записи + «Что сделано», статус, комментарии. */
  function isAdmin() { return ui.role === 'admin'; }
  function isChief() { return ui.role === 'chief'; }
  function canResolve() { return ui.role === 'executor' || ui.role === 'chief' || ui.role === 'admin'; }
  function canEditRecords() { return ui.role === 'chief' || ui.role === 'admin'; }
  function canDeleteRecords() { return ui.role === 'admin'; }
  function canManageRefs() { return ui.role === 'chief' || ui.role === 'admin'; }
  function canDeleteRefs() { return ui.role === 'admin'; }
  function canExportCsv() { return ui.role === 'chief' || ui.role === 'admin'; }

  function updateRoleButton() {
    const r = ui.role || 'operator';
    const btn = document.getElementById('role-toggle');
    if (btn) {
      btn.innerHTML = ic(ROLE_ICON[r] || 'user');
      btn.title = 'Роль: ' + (ROLE_LABEL[r] || '—');
      btn.setAttribute('aria-label', btn.title);
      btn.classList.toggle('role-admin', r === 'admin');
    }
    const navUsers = document.getElementById('nav-users');
    if (navUsers) navUsers.style.display = isAdmin() ? '' : 'none';
    const inner = document.querySelector('.bottom-nav-inner');
    if (inner) inner.classList.toggle('nav-5', isAdmin());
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
        : 'Роль определяет, что доступно на этом телефоне. Режим без синхронизации: данные хранятся только здесь.'}</div>
      ${roleOptHtml('operator', ui.role)}
      ${roleOptHtml('executor', ui.role)}
      ${roleOptHtml('admin', ui.role)}
      <button type="button" class="btn btn-block" id="role-profile">${ic('user')}Имя и участок</button>
      <button type="button" class="btn btn-block" id="role-connect">${ic('cloud')}Подключиться к журналу</button>
      ${required ? '' : '<button type="button" class="btn btn-block" id="role-cancel">Отмена</button>'}`;
    overlay.classList.add('open');
    sheet.querySelectorAll('[data-role-opt]').forEach((b) => b.addEventListener('click', () => {
      requestRoleChange(b.getAttribute('data-role-opt'));
    }));
    const pfBtn = sheet.querySelector('#role-profile');
    if (pfBtn) pfBtn.addEventListener('click', () => { closeRoleSheet(); openProfileSheet(); });
    const cnBtn = sheet.querySelector('#role-connect');
    if (cnBtn) cnBtn.addEventListener('click', () => { closeRoleSheet(); openConnectSheet(false); });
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



  /* ---------- Подключение, профиль, аккаунт (оверлей conn-overlay) ---------- */
  function openConnOverlay(html) {
    const ov = document.getElementById('conn-overlay');
    const sheet = document.getElementById('conn-sheet');
    sheet.innerHTML = html;
    ov.classList.add('open');
    return sheet;
  }

  function closeConnOverlay() {
    const ov = document.getElementById('conn-overlay');
    if (ov) ov.classList.remove('open');
  }

  /* Минимальное кодирование параметров ссылки-приглашения: экранируем только то,
     что ломает разбор (#, &, =, +, %, пробел); сам URL при этом остаётся читаемым */
  function encParam(v) {
    return String(v == null ? '' : v)
      .replace(/%/g, '%25')
      .replace(/&/g, '%26')
      .replace(/=/g, '%3D')
      .replace(/#/g, '%23')
      .replace(/\+/g, '%2B')
      .replace(/\s/g, '%20');
  }

  /* Ссылка-приглашение: адрес приложения + параметры подключения в hash */
  function buildInviteLink(p) {
    let base = '';
    try {
      base = location.origin + location.pathname.replace(/index\.html$/i, '');
    } catch (e) { base = ''; }
    let link = base + '#/join?u=' + encParam(p.url) + '&k=' + encParam(p.key);
    if (p.name) link += '&n=' + encParam(p.name);
    if (p.section) link += '&s=' + encParam(p.section);
    return link;
  }

  /* Разбор ссылки-приглашения (полной или из QR): { url, key, name, section } или null */
  function parseInviteLink(text) {
    const s = String(text || '').trim();
    if (!s) return null;
    const hi = s.indexOf('#');
    if (hi === -1) return null;
    const hash = s.slice(hi + 1);
    const qi = hash.indexOf('?');
    if (qi === -1) return null;
    const path = hash.slice(0, qi).replace(/^\/+/, '');
    if (path !== 'join') return null;
    let q;
    try { q = new URLSearchParams(hash.slice(qi + 1)); } catch (e) { return null; }
    const url = String(q.get('u') || '').trim();
    const key = String(q.get('k') || '').trim();
    if (!url || !key) return null;
    return {
      url: url, key: key,
      name: String(q.get('n') || '').trim(),
      section: String(q.get('s') || '').trim()
    };
  }

  /* Экран «Подключение к журналу»: две вкладки — «Сотрудник» (код входа) и
     «Администратор» (логин и пароль). required=true — первый запуск (без отмены). */
  function openConnectSheet(required, invite) {
    const inv = invite || {};
    const cfg = (window.Sync && Sync.getConfig) ? Sync.getConfig() : { url: '', code: '' };
    ui.pendingInvite = { name: inv.name || '', section: inv.section || '' };
    const urlVal = String(inv.url || cfg.url || '');
    let urlShort = urlVal;
    try { urlShort = new URL(urlVal).host; } catch (e) { /* ignore */ }
    const urlField = (id) => `<label class="field"><span>Адрес веб-приложения (URL)</span>
          <input id="${id}" type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://script.google.com/macros/s/…/exec" value="${esc(urlVal)}">
        </label>`;
    const sheet = openConnOverlay(`
      <div class="sheet-title">${ic('cloud', 'ic-sm')}Подключение к журналу</div>
      <div class="segmented cn-tabs" id="cn-tabs">
        <button type="button" class="seg-btn on" data-cn-tab="staff">Сотрудник</button>
        <button type="button" class="seg-btn" data-cn-tab="admin">Администратор</button>
      </div>
      <div id="cn-pane-staff">
        <div class="sheet-sub">Введите код входа — личный ключ от администратора. Роль, имя и участок определятся автоматически.</div>
        <div class="form-grid">
          <label class="field"><span>Код входа</span>
            <input id="cn-key" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Например: 3f9c1a7b2d4e6f80" value="${esc(inv.key || cfg.code || '')}">
          </label>
          ${urlVal
            ? `<details class="cn-details"><summary>Сервер: ${esc(urlShort)} (изменить)</summary>${urlField('cn-url')}</details>`
            : urlField('cn-url')}
        </div>
        ${(inv.name || inv.section) ? `<div class="hint" id="cn-invite-info">Приглашение: ${esc(inv.name || '—')}${inv.section ? ' · участок: ' + esc(inv.section) : ''}</div>` : ''}
        <details class="cn-details">
          <summary>Вставить ссылку-приглашение</summary>
          <label class="field"><span>Ссылка-приглашение (из QR или сообщения)</span>
            <textarea id="cn-invite" class="cn-invite" rows="2" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://…/#/join?u=…&amp;k=…&amp;n=…&amp;s=…"></textarea>
          </label>
          <button type="button" class="btn" id="cn-invite-apply">${ic('check')}Заполнить по ссылке</button>
        </details>
        <div class="hint" id="cn-local-note"></div>
        <div class="sheet-error" id="cn-error"></div>
        <div class="sheet-actions${required ? ' single' : ''}">
          ${required ? '' : '<button type="button" class="btn" id="cn-cancel">Отмена</button>'}
          <button type="button" class="btn btn-primary" id="cn-ok">${ic('cloud')}Подключиться</button>
        </div>
        <button type="button" class="btn btn-ghost btn-block" id="cn-local">Работать без синхронизации</button>
        <div class="hint">Без синхронизации данные хранятся только на этом устройстве.</div>
      </div>
      <div id="cn-pane-admin" hidden>
        <div class="sheet-sub">Вход администратора: логин и пароль, заданные в приложении или функцией setAdminCredentials в Apps Script.</div>
        <div class="form-grid">
          <label class="field"><span>Логин</span>
            <input id="cn-login" type="text" autocomplete="username" autocapitalize="off" spellcheck="false" placeholder="admin">
          </label>
          <label class="field"><span>Пароль</span>
            <input id="cn-pass" type="password" autocomplete="current-password" placeholder="Не короче 6 символов">
          </label>
          ${urlVal
            ? `<details class="cn-details"><summary>Сервер: ${esc(urlShort)} (изменить)</summary>${urlField('cn-url2')}</details>`
            : urlField('cn-url2')}
        </div>
        <div class="sheet-error" id="cn-admin-error"></div>
        <div class="sheet-actions${required ? ' single' : ''}">
          ${required ? '' : '<button type="button" class="btn" id="cn-admin-cancel">Отмена</button>'}
          <button type="button" class="btn btn-primary" id="cn-admin-ok">${ic('shield')}Войти как администратор</button>
        </div>
        <div class="hint">Забыли пароль — выполните setAdminCredentials в Apps Script или введите админ-ключ из _meta!B2 на вкладке «Сотрудник».</div>
      </div>
    `);
    const staffPane = sheet.querySelector('#cn-pane-staff');
    const adminPane = sheet.querySelector('#cn-pane-admin');
    sheet.querySelectorAll('[data-cn-tab]').forEach((b) => b.addEventListener('click', () => {
      const tab = b.getAttribute('data-cn-tab');
      sheet.querySelectorAll('[data-cn-tab]').forEach((x) => x.classList.toggle('on', x === b));
      staffPane.hidden = tab !== 'staff';
      adminPane.hidden = tab !== 'admin';
    }));
    const err = sheet.querySelector('#cn-error');
    const setErr = (m) => { if (err) err.textContent = m || ''; };
    const admErr = sheet.querySelector('#cn-admin-error');
    const setAdmErr = (m) => { if (admErr) admErr.textContent = m || ''; };

    const invApply = sheet.querySelector('#cn-invite-apply');
    if (invApply) invApply.addEventListener('click', () => {
      const parsed = parseInviteLink(sheet.querySelector('#cn-invite').value);
      if (!parsed) { setErr('Не удалось разобрать ссылку-приглашение'); return; }
      sheet.querySelector('#cn-url').value = parsed.url;
      sheet.querySelector('#cn-key').value = parsed.key;
      ui.pendingInvite = { name: parsed.name, section: parsed.section };
      setErr('');
      toast('Ссылка разобрана — нажмите «Подключиться»');
    });

    const cancel = sheet.querySelector('#cn-cancel');
    if (cancel) cancel.addEventListener('click', closeConnOverlay);
    const cancel2 = sheet.querySelector('#cn-admin-cancel');
    if (cancel2) cancel2.addEventListener('click', closeConnOverlay);

    const localBtn = sheet.querySelector('#cn-local');
    if (localBtn) localBtn.addEventListener('click', () => {
      closeConnOverlay();
      if (!ui.role) openRoleSheet(true);
    });

    const okBtn = sheet.querySelector('#cn-ok');
    okBtn.addEventListener('click', async () => {
      const url = (sheet.querySelector('#cn-url').value || '').trim();
      const key = (sheet.querySelector('#cn-key').value || '').trim();
      if (!url || !key) { setErr('Укажите адрес веб-приложения и ключ доступа'); return; }
      if (!/^https?:\/\//i.test(url)) { setErr('Адрес должен начинаться с https://'); return; }
      setErr('');
      const prev = Sync.getConfig();
      const prevHtml = okBtn.innerHTML;
      okBtn.disabled = true;
      okBtn.innerHTML = 'Подключение…';
      try {
        Sync.setConfig(url, key);
        await Sync.syncNow();
        okBtn.disabled = false;
        okBtn.innerHTML = prevHtml;
        closeConnOverlay();
        const invNow = ui.pendingInvite || {};
        ui.pendingInvite = null;
        const prof = getProfile();
        const prefill = {
          name: prof.name || invNow.name || '',
          sectionName: prof.sectionName || invNow.section || ''
        };
        if (!prof.name || invNow.name || invNow.section) {
          openProfileSheet({ first: true, prefill: prefill });
        }
      } catch (e2) {
        okBtn.disabled = false;
        okBtn.innerHTML = prevHtml;
        if (prev.url || prev.code) Sync.setConfig(prev.url, prev.code);
        else if (Sync.clearConfig) Sync.clearConfig();
        setErr('Не удалось подключиться: ' + ((e2 && e2.message) ? e2.message : 'ошибка'));
      }
    });

    /* Вкладка «Администратор»: логин и пароль → сервер выдаёт админ-ключ */
    const adminOk = sheet.querySelector('#cn-admin-ok');
    if (adminOk) adminOk.addEventListener('click', async () => {
      const url = (sheet.querySelector('#cn-url2').value || '').trim();
      const login = (sheet.querySelector('#cn-login').value || '').trim();
      const pass = sheet.querySelector('#cn-pass').value || '';
      if (!url || !login || !pass) { setAdmErr('Укажите адрес, логин и пароль'); return; }
      if (!/^https?:\/\//i.test(url)) { setAdmErr('Адрес должен начинаться с https://'); return; }
      setAdmErr('');
      const prev = Sync.getConfig();
      const prevHtml = adminOk.innerHTML;
      adminOk.disabled = true;
      adminOk.innerHTML = 'Вход…';
      try {
        Sync.setConfig(url, '');
        const resp = await Sync.adminLogin(login, pass);
        Sync.setConfig(url, resp.key);
        await Sync.syncNow();
        adminOk.disabled = false;
        adminOk.innerHTML = prevHtml;
        closeConnOverlay();
        ui.pendingInvite = null;
        const prof = getProfile();
        if (!prof.name || !prof.sectionName) openProfileSheet({ first: true });
      } catch (e2) {
        adminOk.disabled = false;
        adminOk.innerHTML = prevHtml;
        if (prev.url || prev.code) Sync.setConfig(prev.url, prev.code);
        else if (Sync.clearConfig) Sync.clearConfig();
        setAdmErr('Не удалось войти: ' + ((e2 && e2.message) ? e2.message : 'ошибка'));
      }
    });

    /* предупреждение, если на устройстве уже есть локальные данные */
    (async () => {
      try {
        const [s, c, r] = await Promise.all([DB.getAllRaw('sections'), DB.getAllRaw('cabinets'), DB.getAllRaw('records')]);
        const alive = (x) => x && !x.demo && !x.deleted;
        const n = s.filter(alive).length + c.filter(alive).length + r.filter(alive).length;
        const note = sheet.querySelector('#cn-local-note');
        if (note && n > 0) {
          note.textContent = 'На устройстве уже есть данные (' + n + '). Если в таблице есть записи — они заменят данные здесь.';
        }
      } catch (e) { /* ignore */ }
    })();

    const firstInput = sheet.querySelector(inv.key ? '#cn-ok' : (inv.url ? '#cn-key' : '#cn-login'));
    if (firstInput && firstInput.focus && !required) setTimeout(() => { try { firstInput.focus(); } catch (e) { /* ignore */ } }, 60);
  }

  /* Профиль: имя (ФИО/ник) и участок. first=true — шаг онбординга после подключения */
  function openProfileSheet(opts) {
    opts = opts || {};
    const prof = getProfile();
    const cur = opts.prefill || { name: prof.name || '', sectionName: prof.sectionName || '' };
    const curName = String(cur.name || '');
    const curSec = String(cur.sectionName || '');
    const secList = state.sections.slice();
    const hasSec = secList.some((s) => s.name === curSec);
    const secOptions = ['<option value="">— не выбран —</option>']
      .concat(secList.map((s) => `<option value="${esc(s.name)}"${curSec === s.name ? ' selected' : ''}>${esc(s.name)}</option>`))
      .join('')
      + ((curSec && !hasSec) ? `<option value="${esc(curSec)}" selected>${esc(curSec)}</option>` : '');
    const sheet = openConnOverlay(`
      <div class="sheet-title">${ic('user', 'ic-sm')}${opts.first ? 'Ваши данные' : 'Имя и участок'}</div>
      <div class="sheet-sub">Имя подставляется в новые записи и комментарии, участок — по умолчанию в форме записи.</div>
      <div class="form-grid">
        <label class="field"><span>Имя (ФИО или ник)</span>
          <input id="pf-name" type="text" autocomplete="name" placeholder="Например: Иванов И.И." value="${esc(curName)}">
        </label>
        <label class="field"><span>Участок</span>
          <select id="pf-section">${secOptions}</select>
        </label>
      </div>
      <div class="sheet-error" id="pf-error"></div>
      <div class="sheet-actions${opts.first ? ' single' : ''}">
        ${opts.first ? '' : '<button type="button" class="btn" id="pf-cancel">Отмена</button>'}
        <button type="button" class="btn btn-primary" id="pf-ok">${ic('save')}${opts.first ? 'Готово' : 'Сохранить'}</button>
      </div>
      ${opts.first ? '<button type="button" class="btn btn-ghost btn-block" id="pf-skip">Пропустить</button>' : ''}
    `);
    const finish = (saved) => {
      closeConnOverlay();
      if (saved) {
        if (window.Sync && Sync.isConfigured()) Sync.syncNow().catch(() => { /* не критично */ });
        onRoute();
      } else if (!ui.role && !keyMode()) {
        openRoleSheet(true);
      }
    };
    const save = () => {
      const name = (sheet.querySelector('#pf-name').value || '').trim();
      const sectionName = (sheet.querySelector('#pf-section').value || '').trim();
      const p = getProfile();
      p.name = name;
      p.sectionName = sectionName;
      const sec = state.sections.find((s) => s.name === sectionName);
      p.sectionId = sec ? sec.id : '';
      saveProfile(p);
      if (name) { try { localStorage.setItem(LS_AUTHOR, name); } catch (e) { /* ignore */ } }
      if (ui.add) {
        if (name) ui.add.author = name;
        if (sec && !ui.add.sectionId) ui.add.sectionId = sec.id;
      }
      toast('Сохранено');
      finish(true);
    };
    sheet.querySelector('#pf-ok').addEventListener('click', save);
    const pc = sheet.querySelector('#pf-cancel');
    if (pc) pc.addEventListener('click', closeConnOverlay);
    const ps = sheet.querySelector('#pf-skip');
    if (ps) ps.addEventListener('click', () => finish(false));
    sheet.querySelectorAll('input').forEach((inp) => inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); save(); }
    }));
  }

  /* Карточка аккаунта (кнопка роли в шапке в режиме синхронизации): информация, без смены роли */
  function openAccountSheet() {
    const st = (window.Sync && Sync.getStatus) ? Sync.getStatus() : {};
    const cfg = (window.Sync && Sync.getConfig) ? Sync.getConfig() : { url: '', code: '' };
    const prof = getProfile();
    const role = ui.role || st.role || '';
    const adm = role === 'admin';
    const sheet = openConnOverlay(`
      <div class="sheet-title">${ic(ROLE_ICON[role] || 'user', 'ic-sm')}${esc(ROLE_LABEL[role] || 'Профиль')}</div>
      <div class="sheet-sub">${adm
        ? 'Администратор один: входит с любого устройства по логину и паролю.'
        : 'Роль определяется кодом входа. Сменить её может администратор в разделе «Люди».'}</div>
      <div class="card acc-card">
        <div class="hint">${esc(prof.name || 'Имя не указано')}${prof.sectionName ? ' · ' + esc(prof.sectionName) : ''}</div>
        <div class="hint">${cfg.url ? 'Подключено: ' + esc(cfg.url) : 'Синхронизация не настроена'}</div>
      </div>
      ${adm ? `
      <button type="button" class="btn btn-block" id="acc-creds">${ic('lock')}Логин и пароль администратора</button>` : `
      <div class="card acc-card">
        <div class="hint">Мой код входа — по нему можно войти с нового телефона или после переустановки:</div>
        <div class="key-row"><span class="key-val" id="acc-code">${esc(cfg.code || '—')}</span></div>
        <button type="button" class="btn" id="acc-copy">${ic('clipboard')}Скопировать код входа</button>
      </div>`}
      <button type="button" class="btn btn-block" id="acc-profile">${ic('user')}Имя и участок</button>
      <button type="button" class="btn btn-block" id="acc-key">${ic('cloud')}Изменить ключ / адрес</button>
      <button type="button" class="btn btn-ghost btn-block" id="acc-cancel">Закрыть</button>
    `);
    sheet.querySelector('#acc-profile').addEventListener('click', () => { closeConnOverlay(); openProfileSheet(); });
    sheet.querySelector('#acc-key').addEventListener('click', () => { closeConnOverlay(); openConnectSheet(false); });
    const accCopy = sheet.querySelector('#acc-copy');
    if (accCopy) accCopy.addEventListener('click', () => copyText(cfg.code, 'Код входа скопирован'));
    const credsBtn = sheet.querySelector('#acc-creds');
    if (credsBtn) credsBtn.addEventListener('click', () => { closeConnOverlay(); openAdminCredsSheet(); });
    sheet.querySelector('#acc-cancel').addEventListener('click', closeConnOverlay);
  }

  /* Логин и пароль администратора: вход с любого устройства по ним (сервер сверяет хеш) */
  function openAdminCredsSheet() {
    const sheet = openConnOverlay(`
      <div class="sheet-title">${ic('lock', 'ic-sm')}Логин и пароль администратора</div>
      <div class="sheet-sub">По ним администратор входит с любого устройства. В таблице пароль хранится только как хеш.</div>
      <div class="form-grid">
        <label class="field"><span>Логин</span>
          <input id="ac-login" type="text" autocomplete="username" autocapitalize="off" spellcheck="false" placeholder="admin">
        </label>
        <label class="field"><span>Новый пароль</span>
          <input id="ac-pass" type="password" autocomplete="new-password" placeholder="Не короче 6 символов">
        </label>
        <label class="field"><span>Повторите пароль</span>
          <input id="ac-pass2" type="password" autocomplete="new-password">
        </label>
      </div>
      <div class="sheet-error" id="ac-error"></div>
      <div class="sheet-actions">
        <button type="button" class="btn" id="ac-cancel">Отмена</button>
        <button type="button" class="btn btn-primary" id="ac-ok">${ic('save')}Сохранить</button>
      </div>
    `);
    const err = sheet.querySelector('#ac-error');
    sheet.querySelector('#ac-cancel').addEventListener('click', closeConnOverlay);
    sheet.querySelector('#ac-ok').addEventListener('click', async () => {
      const login = (sheet.querySelector('#ac-login').value || '').trim();
      const p1 = sheet.querySelector('#ac-pass').value || '';
      const p2 = sheet.querySelector('#ac-pass2').value || '';
      if (!login) { err.textContent = 'Укажите логин'; return; }
      if (p1.length < 6) { err.textContent = 'Пароль — не короче 6 символов'; return; }
      if (p1 !== p2) { err.textContent = 'Пароли не совпадают'; return; }
      err.textContent = '';
      try {
        await Sync.adminSetCredentials(login, p1);
        closeConnOverlay();
        toast('Логин и пароль администратора сохранены');
      } catch (e) {
        err.textContent = 'Не удалось: ' + ((e && e.message) ? e.message : 'ошибка');
      }
    });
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
    const prof = getProfile();
    let author = profileName() || storedAuthor();
    const secOk = prof.sectionId && state.sections.some((s) => s.id === prof.sectionId);
    return {
      sectionId: secOk ? prof.sectionId : '', cabinetId: '',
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
    const role = ui.role || 'master';
    const canType = canEditRecords();                 /* тип и критичность: начальник цеха и админ */
    const withSolution = canResolve();                /* «Что сделано»: исполнитель, начальник цеха, админ */
    const descRequired = !isAdmin();
    const submitRequest = (role === 'master' || role === 'operator');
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
          ${canType ? `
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

        <button type="submit" class="btn btn-primary btn-block btn-lg" id="a-save">${submitRequest ? ic('send') + 'Отправить заявку' : ic('check') + 'Создать запись'}</button>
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
    const role = ui.role || 'master';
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
      const solution = canResolve() ? (a.solution || '').trim() : '';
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
        type: canEditRecords() ? a.type : 'fault',
        severity: canEditRecords() ? a.severity : 'medium',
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
      if (rec.status === 'open') markOpenSeen(rec.id);
      ui.add = null;
      toast((role === 'master' || role === 'operator') ? 'Заявка отправлена' : 'Запись сохранена');
      window.location.hash = '#/record/' + rec.id;
    } catch (err) {
      console.error(err);
      toast('Ошибка сохранения: ' + err.message);
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = (role === 'master' || role === 'operator') ? ic('send') + 'Отправить заявку' : ic('check') + 'Создать запись';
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

    /* Правка полей записи (начальник цеха и администратор) */
    const recEditing = canEditRecords() && !!ui.recEdit[r.id];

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
          ${canEditRecords() ? `<button type="button" class="btn btn-sm" id="rec-edit-toggle">${ic('pencil')}Изменить запись</button>` : ''}
        </div>

        ${recEditing ? `
        <form class="card form-grid" id="rec-edit-form">
          <div class="section-title">Редактирование записи</div>
          <div class="field">
            <span>Тип</span>
            <div class="segmented">
              <button type="button" class="seg-btn${r.type === 'accident' ? ' on' : ''}" data-er-type="accident">Авария</button>
              <button type="button" class="seg-btn${r.type === 'fault' ? ' on' : ''}" data-er-type="fault">Неисправность</button>
              <button type="button" class="seg-btn${r.type === 'request' ? ' on' : ''}" data-er-type="request">Заявка</button>
            </div>
          </div>
          <div class="field">
            <span>Критичность</span>
            <div class="segmented">
              <button type="button" class="seg-btn${r.severity === 'high' ? ' on' : ''}" data-er-sev="high">Высокая</button>
              <button type="button" class="seg-btn${r.severity === 'medium' ? ' on' : ''}" data-er-sev="medium">Средняя</button>
              <button type="button" class="seg-btn${r.severity === 'low' ? ' on' : ''}" data-er-sev="low">Низкая</button>
            </div>
          </div>
          <label class="field"><span>Описание</span>
            <textarea id="rec-edit-desc">${esc(r.description || '')}</textarea>
          </label>
          <div class="row-2">
            <button type="submit" class="btn btn-primary">${ic('save')}Сохранить</button>
            <button type="button" class="btn" id="rec-edit-cancel">Отмена</button>
          </div>
        </form>` : ''}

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

        ${canDeleteRecords() ? `<button type="button" class="btn btn-danger btn-block" id="rec-delete">${ic('trash')}Удалить запись</button>` : ''}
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
        const author = profileName() || storedAuthor();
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
        if (!canDeleteRecords()) return;
        if (!confirm('Удалить запись безвозвратно?')) return;
        await DB.del('records', r.id);
        state.records = state.records.filter((x) => x.id !== r.id);
        toast('Запись удалена');
        window.location.hash = '#/journal';
      });
    }

    const editToggle = document.getElementById('rec-edit-toggle');
    if (editToggle) editToggle.addEventListener('click', () => {
      ui.recEdit[r.id] = !ui.recEdit[r.id];
      renderRecord(r.id);
    });

    const editForm = document.getElementById('rec-edit-form');
    if (editForm) {
      let eType = r.type || 'fault';
      let eSev = r.severity || 'medium';
      editForm.querySelectorAll('[data-er-type]').forEach((b) => b.addEventListener('click', () => {
        eType = b.getAttribute('data-er-type');
        editForm.querySelectorAll('[data-er-type]').forEach((x) => x.classList.toggle('on', x === b));
      }));
      editForm.querySelectorAll('[data-er-sev]').forEach((b) => b.addEventListener('click', () => {
        eSev = b.getAttribute('data-er-sev');
        editForm.querySelectorAll('[data-er-sev]').forEach((x) => x.classList.toggle('on', x === b));
      }));
      const ec = document.getElementById('rec-edit-cancel');
      if (ec) ec.addEventListener('click', () => { ui.recEdit[r.id] = false; renderRecord(r.id); });
      editForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        if (!canEditRecords()) return;
        const desc = (document.getElementById('rec-edit-desc').value || '').trim();
        if (!desc && !isAdmin()) { toast('Опишите неисправность'); return; }
        r.type = eType;
        r.severity = eSev;
        r.description = desc;
        r.updatedAt = Date.now();
        r.history = r.history || [];
        r.history.push({ at: Date.now(), text: 'Изменено: описание/тип/критичность' });
        await DB.put('records', r);
        ui.recEdit[r.id] = false;
        toast('Запись сохранена');
        renderRecord(r.id);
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
    const adm = canManageRefs();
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
      el.innerHTML = emptyState('box', 'Шкафов пока нет', canManageRefs()
        ? 'Нажмите «+ Шкаф», чтобы добавить первый.'
        : 'Список шкафов появится, когда их добавит начальник цеха или администратор.');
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
    if (!canManageRefs()) {
      app.innerHTML = `<section class="screen"><a class="back-link" href="#/cabinets">${ic('arrow-left', 'ic-sm')}Шкафы</a>${emptyState('shield', 'Недоступно', 'Участки меняют начальник цеха и администратор.')}</section>`;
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
          ${canDeleteRefs() ? `<button type="button" class="btn btn-sm btn-danger" data-sec-del="${esc(s.id)}">${ic('trash')}Удалить</button>` : ''}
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
    sec.updatedAt = Date.now();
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
    if (!canDeleteRefs()) return;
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
    const editing = canManageRefs() && !!ui.cabinetEdit[id];
    const manageRefs = canManageRefs();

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
          <div class="${manageRefs ? 'row-2' : ''}">
            <button type="button" class="btn btn-sm${manageRefs ? '' : ' btn-block'}" id="qr-print" title="Печать наклейки">${ic('printer')}Печать</button>
            ${manageRefs ? `<button type="button" class="btn btn-sm" id="cab-edit-toggle">${ic('pencil')}Изменить</button>` : ''}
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

        ${canDeleteRefs() ? `<button type="button" class="btn btn-danger btn-block" id="cab-delete">${ic('trash')}Удалить шкаф</button>` : ''}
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
        c.updatedAt = Date.now();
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
    if (!canDeleteRefs()) return;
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
    const sk = skewText(st);
    if (sk) s += ' · ' + sk;
    return s;
  }

  /* Предупреждение о расхождении часов устройства с сервером (> 3 мин) */
  function skewText(st) {
    if (!st || typeof st.skew !== 'number') return '';
    const mins = Math.round(Math.abs(st.skew) / 60000);
    if (mins < 3) return '';
    return '⚠ время на устройстве отличается от сервера на ' + mins + ' мин — правки могут не применяться';
  }

  function syncRoleLabel(role) {
    return ROLE_LABEL[role] || '';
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
          <div class="hint">Общая база — в Google Таблице. Права определяет код входа. Фото остаются на устройстве.</div>
        </div>`;
  }

  async function doManualSync() {
    if (!window.Sync) return;
    if (!Sync.isConfigured()) { toast('Сначала укажите адрес и код синхронизации'); return; }
    try {
      const res = await Sync.syncNow();
      if (res.rejected) {
        let why = ' — недостаточно прав или на сервере более новая версия';
        if (res.rejectedStale > 0 && !(res.rejectedForbidden > 0)) {
          why = ' — на сервере более новая версия, данные обновлены (повторите правку)';
        } else if (res.rejectedForbidden > 0 && !(res.rejectedStale > 0)) {
          why = ' — недостаточно прав ключа';
        }
        toast('Синхронизировано; сервер отклонил изменений: ' + res.rejected + why);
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
    applyServerProfile(st);
    if (!skewWarned && st && st.configured && st.phase === 'ok' && typeof st.skew === 'number'
      && Math.abs(st.skew) > 180000) {
      skewWarned = true;
      toast('Время на устройстве отличается от сервера на ' + Math.round(Math.abs(st.skew) / 60000)
        + ' мин — правки могут не применяться. Включите автоматическое время.');
    }
    applyRoleFromKey(st);
  }

  /* Роль в режиме синхронизации приходит с сервера вместе с ответом ключа:
     применяем её к интерфейсу, если она изменилась (первый вход, смена роли админом). */
  function applyRoleFromKey(st) {
    if (!st || !st.configured || !st.role) return;
    if (ui.role === st.role) return;
    ui.role = st.role;
    try { localStorage.setItem(LS_ROLE, st.role); } catch (e) { /* ignore */ }
    updateRoleButton();
    const shell = document.getElementById('app-shell');
    if (shell) {
      try { onRoute(); } catch (e) { /* ignore */ }
    }
    toast('Роль по ключу: ' + (ROLE_LABEL[st.role] || st.role));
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

  /* ---------- Уведомление о новых открытых записях (баннер сверху) ----------
     fj_open_seen — какие открытые записи уже видели. После синхронизации новые открытые
     записи (созданные не на этом устройстве) показываются баннером: до 3 штук, ~12 секунд. */
  const LS_OPEN_SEEN = 'fj_open_seen';
  function seenOpenIds() {
    try {
      const raw = localStorage.getItem(LS_OPEN_SEEN);
      if (raw === null) return null;
      const a = JSON.parse(raw);
      return Array.isArray(a) ? a : null;
    } catch (e) { return null; }
  }
  function saveSeenOpenIds(ids) {
    try { localStorage.setItem(LS_OPEN_SEEN, JSON.stringify(ids)); } catch (e) { /* ignore */ }
  }
  function currentOpenIds() {
    return state.records.filter((r) => r.status === 'open' && !r.demo).map((r) => r.id);
  }
  function initOpenSeen() { saveSeenOpenIds(currentOpenIds()); }
  function markOpenSeen(id) {
    const a = seenOpenIds() || [];
    if (a.indexOf(id) === -1) { a.push(id); saveSeenOpenIds(a); }
  }
  function showOpenAlert(r) {
    const host = document.getElementById('alerts');
    if (!host) return;
    const el = document.createElement('div');
    el.className = 'alert-banner sev-' + (r.severity || 'medium');
    el.innerHTML = '<div class="ab-text">' + ic('zap', 'ic-sm')
      + '<b>' + esc(TYPE_LABEL[r.type] || r.type) + '</b> · ' + esc(SEV_LABEL[r.severity] || r.severity || '')
      + ' · ' + esc(r.sectionName || '') + ' · ' + esc(r.cabinetCode || '')
      + (r.location ? ' — ' + esc(r.location) : '') + '</div>'
      + '<button type="button" class="btn btn-sm ab-open">Открыть</button>'
      + '<button type="button" class="btn btn-sm btn-ghost ab-close" aria-label="Закрыть">×</button>';
    el.querySelector('.ab-open').addEventListener('click', () => {
      el.remove();
      window.location.hash = '#/record/' + r.id;
    });
    el.querySelector('.ab-close').addEventListener('click', () => el.remove());
    host.appendChild(el);
    while (host.children.length > 3) host.removeChild(host.firstChild);
    setTimeout(() => { try { el.remove(); } catch (e) { /* ignore */ } }, 12000);
    try { if (navigator.vibrate) navigator.vibrate(200); } catch (e) { /* ignore */ }
  }
  function notifyNewOpen(beforeIds) {
    const seen = seenOpenIds();
    if (seen === null) { initOpenSeen(); return; }
    const fresh = state.records.filter((r) => r.status === 'open' && !r.demo
      && beforeIds.indexOf(r.id) === -1 && seen.indexOf(r.id) === -1);
    const merged = seen.slice();
    state.records.forEach((r) => {
      if (r.status === 'open' && !r.demo && merged.indexOf(r.id) === -1) merged.push(r.id);
    });
    saveSeenOpenIds(merged);
    fresh.slice(0, 3).forEach(showOpenAlert);
  }

  function initSync() {
    if (!window.Sync) return;
    Sync.onStatus(onSyncStatus);
    if (typeof Sync.onNotice === 'function') Sync.onNotice((text) => { if (text) toast(text); });
    Sync.onData(async () => {
      const before = currentOpenIds();
      await reloadAll();
      notifyNewOpen(before);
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

        ${canExportCsv() ? `
        <div class="card form-grid">
          <div class="section-title">Данные и отчёты</div>
          <button type="button" class="btn" id="btn-csv">${ic('sheet')}Экспорт CSV (для Excel)</button>
          ${isAdmin() ? `
          <button type="button" class="btn" id="btn-backup">${ic('save')}Резервная копия (JSON)</button>
          <button type="button" class="btn" id="btn-import">${ic('upload')}Импорт из JSON</button>
          <input type="file" id="import-input" accept="application/json,.json" hidden>` : ''}
        </div>` : ''}

        ${syncCardHtml()}

        <div class="card">
          <div class="section-title">Установка на телефон</div>
          <div class="hint">Браузер телефона → меню → «Установить приложение» (или «На экран „Домой“»). Работает без интернета.</div>
        </div>
      </section>`;

    const csvBtn = document.getElementById('btn-csv');
    if (csvBtn) csvBtn.addEventListener('click', exportCsv);
    if (isAdmin()) {
      const bkBtn = document.getElementById('btn-backup');
      if (bkBtn) bkBtn.addEventListener('click', exportBackup);
      const imBtn = document.getElementById('btn-import');
      if (imBtn) imBtn.addEventListener('click', () => document.getElementById('import-input').click());
      const imInput = document.getElementById('import-input');
      if (imInput) imInput.addEventListener('change', importBackup);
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

  function drawQrToCanvas(canvasId, link, errId) {
    const cv = document.getElementById(canvasId);
    const err = errId ? document.getElementById(errId) : null;
    if (!cv || !window.FJQR) return;
    try {
      FJQR.toCanvas(cv, link, { quiet: 4, scale: 4 });
      cv.style.display = '';
    } catch (e) {
      cv.style.display = 'none';
      if (err) err.textContent = 'Слишком длинные данные для QR (' + link.length + ' симв.) — сократите имя или отправьте ссылку текстом.';
    }
  }

  async function copyText(text, okMsg) {
    const val = String(text == null ? '' : text);
    if (!val) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(val);
        toast(okMsg || 'Скопировано');
        return;
      }
    } catch (e) { /* запасной способ ниже */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = val;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      toast(okMsg || 'Скопировано');
    } catch (e2) {
      toast('Не удалось скопировать — выделите текст вручную');
    }
  }

  /* ---------- Переход по ссылке-приглашению (#/join?u=…&k=…&n=…&s=…) ---------- */
  function renderJoin(query) {
    const inv = {
      url: String(query.get('u') || '').trim(),
      key: String(query.get('k') || '').trim(),
      name: String(query.get('n') || '').trim(),
      section: String(query.get('s') || '').trim()
    };
    if (!inv.url || !inv.key) {
      toast('Ссылка-приглашение неполная');
      window.location.hash = '#/journal';
      return;
    }
    if (keyMode() && ui.role) {
      const cfg = Sync.getConfig();
      if (cfg.url === inv.url && cfg.code === inv.key) { window.location.hash = '#/journal'; return; }
      if (!confirm('На устройстве уже настроено подключение. Заменить на новое из ссылки?')) {
        window.location.hash = '#/journal';
        return;
      }
    }
    renderJournal();
    openConnectSheet(!(keyMode() && ui.role), inv);
  }

  /* ---------- Пользователи (администратор): устройства, роли, блокировка, ключи ---------- */
  function agoText(ts) {
    if (!ts) return '—';
    const diff = Date.now() - ts;
    if (diff < 60000) return 'только что';
    if (diff < 3600000) return Math.floor(diff / 60000) + ' мин назад';
    if (diff < 86400000) return Math.floor(diff / 3600000) + ' ч назад';
    return fmtDateTime(ts);
  }

  function renderUsers() {
    setActiveNav('users');
    setSub('Люди', '');
    if (!isAdmin()) {
      app.innerHTML = `<section class="screen">${emptyState('lock', 'Только для администратора', 'Раздел «Люди» доступен администратору.')}</section>`;
      return;
    }
    if (!keyMode()) {
      app.innerHTML = `<section class="screen"><div class="card">
        <div class="section-title">${ic('users', 'ic-sm')}Люди</div>
        <div class="hint">Список появится после подключения синхронизации с Google Таблицей.</div>
      </div></section>`;
      return;
    }
    const u = ui.users;
    const nu = ui.newUser || null;
    const secOpts = ['<option value="">— участок не указан —</option>']
      .concat(state.sections.map((s) => `<option value="${esc(s.name)}">${esc(s.name)}</option>`)).join('');
    const roleSeg = STAFF_ROLES.map((r) =>
      `<button type="button" class="seg-btn${ui.nuRole === r ? ' on' : ''}" data-nu-role="${r}">${ROLE_LABEL[r]}</button>`).join('');
    let body = '';
    if (u.loading) body = '<div class="card"><div class="hint">Загрузка…</div></div>';
    else if (u.error) body = `<div class="card"><div class="sheet-error">${esc(u.error)}</div></div>`;
    else if (u.users) body = usersListHtml(u);
    else body = '<div class="card"><div class="hint">Загрузка…</div></div>';
    app.innerHTML = `<section class="screen">
      <div class="card form-grid" id="nu-card">
        <div class="section-title">${ic('user', 'ic-sm')}Новый сотрудник</div>
        <div class="hint">Выберите роль и нажмите «Создать». Имя и участок можно не заполнять — сотрудник укажет их сам при первом входе.</div>
        <div class="field">
          <span>Роль *</span>
          <div class="segmented seg-wrap" id="nu-role-seg">${roleSeg}</div>
        </div>
        <label class="field"><span>Имя (ФИО или ник)</span>
          <input id="nu-name" type="text" autocomplete="off" placeholder="Например: Иванов И.И.">
        </label>
        <label class="field"><span>Участок</span>
          <select id="nu-section">${secOpts}</select>
        </label>
        <button type="button" class="btn btn-primary" id="nu-create">${ic('qr')}Создать код входа и QR</button>
        <div class="sheet-error" id="nu-error"></div>
      </div>
      ${nu ? `<div class="card form-grid" id="nu-result">
        <div class="section-title">${ic('check', 'ic-sm')}Сотрудник: ${esc(nu.name || 'без имени')}</div>
        <div class="hint">Код входа — передайте сотруднику; также он войдёт по QR или ссылке.</div>
        <div class="key-row"><span class="key-val" id="nu-key">${esc(nu.key)}</span></div>
        <div class="hint">Роль: ${esc(roleLabel(nu.role))}${nu.section ? ' · участок: ' + esc(nu.section) : ''}</div>
        <canvas id="nu-qr" class="qc-qr"></canvas>
        <div class="qc-link" id="nu-link">${esc(nu.link)}</div>
        <button type="button" class="btn" id="nu-copy">${ic('clipboard')}Скопировать код входа</button>
      </div>` : ''}
      <div class="card form-grid">
        <div class="section-title">${ic('users', 'ic-sm')}Сотрудники</div>
        <button type="button" class="btn" id="users-refresh">${ic('refresh')}Обновить список</button>
      </div>
      ${body}
    </section>`;
    const rb = document.getElementById('users-refresh');
    if (rb) rb.addEventListener('click', () => { ui.users = { loading: false, error: '', users: null, keys: null }; loadUsers(); });
    app.querySelectorAll('[data-nu-role]').forEach((b) => b.addEventListener('click', () => {
      ui.nuRole = b.getAttribute('data-nu-role');
      app.querySelectorAll('[data-nu-role]').forEach((x) => x.classList.toggle('on', x === b));
    }));
    const nc = document.getElementById('nu-create');
    if (nc) nc.addEventListener('click', createNewUser);
    if (nu) {
      const cp = document.getElementById('nu-copy');
      if (cp) cp.addEventListener('click', () => copyText(nu.key, 'Код входа скопирован'));
      drawQrToCanvas('nu-qr', nu.link, 'nu-error');
    }
    wireUsersHandlers();
    if (!u.loading && !u.users) loadUsers();
  }

  /* «Новый сотрудник»: роль из пула (chief / master / executor), личный код + QR.
     Имя и участок — по желанию: сотрудник может заполнить их сам при первом входе. */
  async function createNewUser() {
    const err = document.getElementById('nu-error');
    if (err) err.textContent = '';
    const name = (document.getElementById('nu-name').value || '').trim();
    const section = (document.getElementById('nu-section').value || '').trim();
    const role = ui.nuRole || '';
    if (!role) { if (err) err.textContent = 'Выберите роль сотрудника'; return; }
    const btn = document.getElementById('nu-create');
    if (btn) btn.disabled = true;
    try {
      const res = await Sync.userCreate(name, section, role);
      const cfg = Sync.getConfig();
      const link = buildInviteLink({ url: cfg.url, key: res.key, name: name, section: section });
      ui.newUser = { name: name, section: section, role: role, key: res.key, link: link };
      ui.users = { loading: false, error: '', users: null, keys: null };
      toast(name ? 'Сотрудник создан: ' + name : 'Код входа создан');
      renderUsers();
    } catch (e2) {
      if (btn) btn.disabled = false;
      if (err) err.textContent = 'Не удалось: ' + ((e2 && e2.message) ? e2.message : 'ошибка');
    }
  }

  async function loadUsers() {
    if (!window.Sync || !Sync.isConfigured()) return;
    ui.users.loading = true;
    ui.users.error = '';
    const r = parseRoute();
    if ((r.parts[0] || '') === 'users') renderUsers();
    try {
      const res = await Sync.usersList();
      ui.users = { loading: false, error: '', users: res.users || [], keys: res.keys || [] };
    } catch (err) {
      ui.users = {
        loading: false,
        error: 'Не удалось загрузить: ' + ((err && err.message) ? err.message : 'ошибка'),
        users: null, keys: null
      };
    }
    const r2 = parseRoute();
    if ((r2.parts[0] || '') === 'users') renderUsers();
  }

  function usersListHtml(u) {
    const users = u.users || [];
    const cards = users.map((d) => {
      const role = d.role || '';
      const opt = (v) => `<option value="${v}"${role === v ? ' selected' : ''}>${ROLE_LABEL[v]}</option>`;
      return `<div class="card user-card${d.blocked ? ' blocked' : ''}" data-device="${esc(d.deviceId)}">
        <div class="user-head">
          <div class="user-name">${esc(d.name || 'Без имени')}</div>
          <div class="user-role">${esc(roleLabel(role))}${d.pendingRole ? ' <span class="badge">новый код</span>' : ''}${d.blocked ? ' <span class="badge sev-high">отключено</span>' : ''}</div>
        </div>
        <div class="hint">${esc(d.section || 'участок не указан')} · код: ${esc(d.keyName || '—')}</div>
        <div class="hint">${esc(d.platform || '—')}${d.appVersion ? ' · v' + esc(d.appVersion) : ''} · был(а): ${esc(agoText(d.lastSeen))}</div>
        <div class="user-actions">
          <select class="user-role-sel" data-role-sel>${opt('chief')}${opt('master')}${opt('executor')}</select>
          <button type="button" class="btn" data-role-apply="${esc(d.deviceId)}">${ic('check')}Сменить роль</button>
          <button type="button" class="btn${d.blocked ? '' : ' btn-danger'}" data-block="${esc(d.deviceId)}" data-blocked="${d.blocked ? '1' : '0'}">${ic(d.blocked ? 'lock-open' : 'lock')}${d.blocked ? 'Разблокировать' : 'Отключить'}</button>
          <button type="button" class="btn btn-danger" data-user-del="${esc(d.deviceId)}">${ic('trash')}Удалить</button>
        </div>
      </div>`;
    }).join('');
    const keys = (u.keys || []).map((k) => `<div class="key-row">
        <span class="key-val">${esc(k.key)}</span>
        <span class="hint">${esc(roleLabel(k.role))}${k.name ? ' · ' + esc(k.name) : ''}${k.inUse ? ' · используется' : ''}${k.active === false ? ' · отключён' : ''}</span>
        ${k.inUse ? '' : `<button type="button" class="btn btn-sm btn-danger" data-key-del="${esc(k.key)}">${ic('trash')}Удалить</button>`}
      </div>`).join('');
    return `${users.length ? cards : '<div class="card"><div class="hint">Пока никто не подключался. Создайте сотрудника выше.</div></div>'}
      <div class="card">
        <div class="section-title">${ic('lock', 'ic-sm')}Коды входа</div>
        ${keys || '<div class="hint">Кодов нет.</div>'}
        <div class="hint">Код создаётся в «Новый сотрудник». У личного кода роль меняется в его же строке.</div>
      </div>`;
  }

  function wireUsersHandlers() {
    document.querySelectorAll('[data-role-apply]').forEach((b) => b.addEventListener('click', async () => {
      const id = b.getAttribute('data-role-apply');
      const card = b.closest('.user-card');
      const sel = card ? card.querySelector('[data-role-sel]') : null;
      const role = sel ? sel.value : '';
      if (!role) return;
      b.disabled = true;
      try {
        const res = await Sync.userSetRole(id, role);
        toast(res && res.mode === 'newKey'
          ? 'Роль изменена — устройство получит новый код при синхронизации'
          : 'Роль изменена: ' + roleLabel(role) + ' — применится при синхронизации');
        await loadUsers();
      } catch (err) {
        toast('Не удалось: ' + ((err && err.message) ? err.message : 'ошибка'));
        b.disabled = false;
      }
    }));
    document.querySelectorAll('[data-block]').forEach((b) => b.addEventListener('click', async () => {
      const id = b.getAttribute('data-block');
      const blocked = b.getAttribute('data-blocked') === '1';
      const next = !blocked;
      if (next && !confirm('Отключить это устройство? Синхронизация с ним будет запрещена до разблокировки.')) return;
      b.disabled = true;
      try {
        await Sync.userSetBlocked(id, next);
        toast(next ? 'Устройство отключено' : 'Устройство разблокировано');
        await loadUsers();
      } catch (err) {
        toast('Не удалось: ' + ((err && err.message) ? err.message : 'ошибка'));
        b.disabled = false;
      }
    }));
    document.querySelectorAll('[data-user-del]').forEach((b) => b.addEventListener('click', async () => {
      const id = b.getAttribute('data-user-del');
      const card = b.closest('.user-card');
      const nameEl = card ? card.querySelector('.user-name') : null;
      const nm = nameEl ? nameEl.textContent : 'сотрудника';
      if (!confirm('Удалить устройство «' + nm + '»? Код входа тоже удалится, если им никто не пользуется.')) return;
      b.disabled = true;
      try {
        await Sync.userDelete(id);
        toast('Устройство удалено');
        await loadUsers();
      } catch (err) {
        toast('Не удалось: ' + ((err && err.message) ? err.message : 'ошибка'));
        b.disabled = false;
      }
    }));
    document.querySelectorAll('[data-key-del]').forEach((b) => b.addEventListener('click', async () => {
      const key = b.getAttribute('data-key-del');
      if (!confirm('Удалить код входа ' + key + '?')) return;
      b.disabled = true;
      try {
        await Sync.keyDelete(key);
        toast('Код входа удалён');
        await loadUsers();
      } catch (err) {
        toast('Не удалось: ' + ((err && err.message) ? err.message : 'ошибка'));
        b.disabled = false;
      }
    }));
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
      for (const s of sections) { s.updatedAt = Date.now(); await DB.put('sections', s); }
      for (const c of cabinets) { c.updatedAt = Date.now(); await DB.put('cabinets', c); }
      for (const r of records) { r.updatedAt = Date.now(); await DB.put('records', r); }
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
      if (seenOpenIds() === null) initOpenSeen();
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

    /* Профиль: переносим старое имя автора (fj_author) в профиль */
    try {
      const p0 = getProfile();
      if (!p0.name) {
        const a0 = storedAuthor();
        if (a0) { p0.name = a0; saveProfile(p0); }
      }
    } catch (e) { /* ignore */ }

    ui.role = getStoredRole();
    if (keyMode()) {
      const st0 = Sync.getStatus();
      if (st0.role) ui.role = st0.role;
    }
    updateRoleButton();
    document.getElementById('role-toggle').addEventListener('click', () => {
      if (keyMode()) openAccountSheet(); else openRoleSheet(false);
    });

    const syncBtn = document.getElementById('sync-indicator');
    if (syncBtn) syncBtn.addEventListener('click', doManualSync);

    registerServiceWorker();
    onRoute();
    const connOv = document.getElementById('conn-overlay');
    if (!keyMode() && !ui.role && !(connOv && connOv.classList.contains('open'))) openConnectSheet(true);
    initSync();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }










})();

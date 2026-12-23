/* sync.js — синхронизация локальной базы с Google Таблицей через Apps Script.
 *
 * Протокол (один запрос — один JSON):
 *   запрос:  { v: 1, code, since, changes: { sections, cabinets, records } }
 *   ответ:   { ok: true, serverTime, changes: { sections, cabinets, records } }
 *            { ok: false, error: 'bad_code' | 'bad_request' | 'busy' | 'internal' }
 *   since = null — «первая синхронизация»: сервер возвращает всё.
 *   У каждого объекта на сервере есть служебное поле srv — серверное время записи;
 *   клиент тянет изменения с srv > since и курсором считает serverTime (с запасом).
 *
 * Слияние: побеждает более поздний updatedAt; удаления — «надгробия» deleted: true.
 * Фото (photos) в таблицу не отправляются — остаются на устройстве, где сделаны.
 * Транспорт: POST fetch с Content-Type text/plain (без CORS-preflight), а если
 * Google/сеть не дали ответ — запасной JSONP через <script> (GET ?cb=&p=).
 */
(function (global) {
  'use strict';

  const LS_URL = 'fj_sync_url';
  const LS_CODE = 'fj_sync_code';
  const LS_STATE = 'fj_sync_state';
  const STORES = ['sections', 'cabinets', 'records'];
  const OVERLAP_MS = 5000;        // перекрытие курсора: перезапрос последних 5 с (безопасно, идемпотентно)
  const TIMEOUT_MS = 20000;
  const AUTO_INTERVAL_MS = 60000; // фоновая синхронизация раз в минуту
  const DEBOUNCE_MS = 2500;       // пауза после локального изменения
  const THROTTLE_MS = 15000;      // не чаще одной авто-синхронизации в 15 с

  const ERR_TEXT = {
    bad_code: 'Неверный код синхронизации',
    bad_request: 'Ошибка запроса',
    busy: 'Таблица занята, повторите позже',
    internal: 'Ошибка на стороне Google',
    not_configured: 'Скрипт не настроен: запустите функцию setup() в Google Apps Script',
    forbidden: 'Недостаточно прав для этого действия',
    device_blocked: 'Устройство отключено администратором',
    device_not_found: 'Устройство не найдено в таблице',
    bad_login: 'Неверный логин или пароль',
    bad_login_format: 'Логин: латиница/цифры/._-, 2–32 символа',
    no_admin_login: 'Логин и пароль администратора ещё не заданы (карточка аккаунта → «Логин и пароль администратора» или функция setAdminCredentials в Apps Script)',
    weak_password: 'Пароль слишком короткий — не короче 6 символов',
    key_in_use: 'Ключ используется устройством — сначала отключите или удалите устройство',
    key_not_found: 'Ключ не найден'
  };

  /* Идентификатор устройства и профиль (те же ключи localStorage, что читает app.js) */
  const LS_DEVICE = 'fj_device_id';
  const LS_PROFILE = 'fj_profile';
  const APP_VERSION = '1.0';
  const ROLE_TITLE = { admin: 'Администратор', executor: 'Исполнитель', operator: 'Мастер цеха' };

  const statusListeners = [];
  const dataListeners = [];
  const noticeListeners = [];
  let phase = 'idle';   // idle | syncing | ok | error
  let lastError = '';
  let lastSent = 0;
  let lastRecv = 0;
  let running = null;
  let again = false;
  let started = false;
  let lastAttemptAt = 0;
  let timer = null;

  /* ---------- Настройки ---------- */
  function lsGet(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }

  function getConfig() {
    let url = lsGet(LS_URL).trim();
    let code = lsGet(LS_CODE).trim();
    const def = global.FJ_SYNC_DEFAULT || null;
    if (!url && def && def.url) url = String(def.url).trim();
    if (!code && def && def.code) code = String(def.code).trim();
    return { url: url, code: code };
  }

  function setConfig(url, code) {
    const prevCode = getConfig().code;
    const nextCode = String(code || '').trim();
    lsSet(LS_URL, String(url || '').trim());
    lsSet(LS_CODE, nextCode);
    if (prevCode !== nextCode) {
      /* другой ключ — прежние роль/имя/участок к нему не относятся: до первой
         синхронизации не подставляем их из старого состояния */
      const st = readState();
      st.role = '';
      st.name = '';
      st.section = '';
      st.skew = null;
      writeState(st);
    }
    emitStatus();
  }

  function clearConfig() {
    try { localStorage.removeItem(LS_URL); localStorage.removeItem(LS_CODE); } catch (e) { /* ignore */ }
    const st = readState();
    st.role = '';
    st.name = '';
    st.section = '';
    st.skew = null;
    writeState(st);
    emitStatus();
  }

  function isConfigured() {
    const c = getConfig();
    return !!(c.url && c.code);
  }

  /* ---------- Устройство и профиль ---------- */
  function getDeviceId() {
    let id = lsGet(LS_DEVICE);
    if (!id) {
      id = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
      lsSet(LS_DEVICE, id);
    }
    return id;
  }

  function readProfile() {
    try {
      const p = JSON.parse(lsGet(LS_PROFILE) || '{}');
      return p && typeof p === 'object' ? p : {};
    } catch (e) {
      return {};
    }
  }

  function detectPlatform() {
    try {
      const ua = (global.navigator && global.navigator.userAgent) || '';
      if (/iPad|iPhone|iPod/.test(ua)
        || (global.navigator.platform === 'MacIntel' && global.navigator.maxTouchPoints > 1)) return 'iOS';
      if (/Android/i.test(ua)) return 'Android';
      if (/Windows/i.test(ua)) return 'Windows';
      if (/Mac/i.test(ua)) return 'macOS';
      if (/Linux/i.test(ua)) return 'Linux';
    } catch (e) { /* ignore */ }
    return 'web';
  }

  function clientInfo() {
    const prof = readProfile();
    return {
      id: getDeviceId(),
      name: String(prof.name || ''),
      section: String(prof.sectionName || ''),
      platform: detectPlatform(),
      appVersion: APP_VERSION
    };
  }

  /* ---------- Состояние (курсор, время последней синхронизации) ---------- */
  function readState() {
    try {
      const s = JSON.parse(lsGet(LS_STATE) || '{}');
      return s && typeof s === 'object' ? s : {};
    } catch (e) {
      return {};
    }
  }
  function writeState(s) { lsSet(LS_STATE, JSON.stringify(s)); }

  function pendingCount() {
    if (!global.DB || typeof DB.getDirty !== 'function') return 0;
    let n = 0;
    STORES.forEach((s) => { n += DB.getDirty(s).length; });
    return n;
  }

  function getStatus() {
    const cfg = getConfig();
    const st = readState();
    return {
      configured: !!(cfg.url && cfg.code),
      phase: phase,
      lastAt: st.lastAt || null,
      lastError: phase === 'error' ? lastError : (st.lastError || ''),
      sent: lastSent,
      recv: lastRecv,
      pending: pendingCount(),
      cursor: (typeof st.cursor === 'number') ? st.cursor : null,
      role: st.role || '',
      name: st.name || '',
      section: st.section || '',
      skew: (typeof st.skew === 'number') ? st.skew : null
    };
  }

  function emitStatus() {
    const st = getStatus();
    statusListeners.forEach((fn) => { try { fn(st); } catch (e) { /* ignore */ } });
  }

  function onStatus(fn) {
    if (typeof fn === 'function') { statusListeners.push(fn); try { fn(getStatus()); } catch (e) { /* ignore */ } }
  }

  function onData(fn) {
    if (typeof fn === 'function') dataListeners.push(fn);
  }

  function onNotice(fn) {
    if (typeof fn === 'function') noticeListeners.push(fn);
  }

  function emitNotice(text) {
    noticeListeners.forEach((fn) => { try { fn(text); } catch (e) { /* ignore */ } });
  }

  /* Сервер прислал новый личный ключ (администратор сменил роль устройства).
     Сохраняем ключ и возвращаем новую роль (или null). */
  function applyNewKey(resp) {
    if (!resp || !resp.newKey) return null;
    if (String(resp.newKey) === getConfig().code) return null;
    lsSet(LS_CODE, String(resp.newKey));
    const newRole = resp.newRole || '';
    if (newRole) {
      emitNotice('Администратор изменил роль: ' + (ROLE_TITLE[newRole] || newRole));
    }
    return newRole || null;
  }

  async function fireDataChanged() {
    for (const fn of dataListeners) {
      try { await fn(); } catch (e) { console.warn('[Sync] data listener:', e); }
    }
  }

  /* ---------- Транспорт ---------- */
  function fetchPost(url, payload) {
    return new Promise((resolve, reject) => {
      let done = false;
      const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      const finish = (err, data) => {
        if (done) return;
        done = true;
        clearTimeout(to);
        if (err) reject(err); else resolve(data);
      };
      const to = setTimeout(() => {
        try { if (ctrl) ctrl.abort(); } catch (e) { /* ignore */ }
        finish(new Error('Сервер не ответил (таймаут)'));
      }, TIMEOUT_MS);
      fetch(url, {
        method: 'POST',
        redirect: 'follow',
        cache: 'no-store',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload),
        signal: ctrl ? ctrl.signal : undefined
      }).then((resp) => {
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        return resp.text();
      }).then((text) => {
        let data;
        try { data = JSON.parse(text); } catch (e) { throw new Error('Некорректный ответ сервера'); }
        finish(null, data);
      }).catch((err) => finish(err));
    });
  }

  let jsonpSeq = 0;
  function jsonpGet(url, payload) {
    return new Promise((resolve, reject) => {
      const cb = '__fjSyncCb' + (++jsonpSeq) + '_' + Date.now();
      const sep = url.indexOf('?') === -1 ? '?' : '&';
      const src = url + sep + 'cb=' + encodeURIComponent(cb) + '&p=' + encodeURIComponent(JSON.stringify(payload));
      const script = document.createElement('script');
      let done = false;
      const finish = (err, data) => {
        if (done) return;
        done = true;
        clearTimeout(to);
        try { delete global[cb]; } catch (e) { global[cb] = undefined; }
        if (script.parentNode) script.parentNode.removeChild(script);
        if (err) reject(err); else resolve(data);
      };
      const to = setTimeout(() => finish(new Error('Сервер не ответил (таймаут)')), TIMEOUT_MS);
      global[cb] = (data) => finish(null, data);
      script.onerror = () => finish(new Error('Нет связи с сервером'));
      script.src = src;
      document.head.appendChild(script);
    });
  }

  /* POST; если транспорт недоступен (сеть/CORS/HTTP-ошибка) — пробуем JSONP через GET */
  async function requestJson(url, payload) {
    let firstErr = null;
    try {
      return await fetchPost(url, payload);
    } catch (err) {
      firstErr = err;
    }
    try {
      return await jsonpGet(url, payload);
    } catch (err) {
      throw firstErr || err;
    }
  }

  function serverError(resp) {
    const code = (resp && resp.error) || 'unknown';
    const e = new Error(ERR_TEXT[code] || ('Ошибка синхронизации: ' + code));
    e.code = code;
    return e;
  }

  /* ---------- Подготовка объектов ---------- */
  function stripForSend(store, obj) {
    const copy = Object.assign({}, obj);
    delete copy.srv;
    if (store === 'records' && !copy.deleted) copy.photos = []; // фото в таблицу не тянем
    return copy;
  }

  function stripForStore(store, remote) {
    const copy = Object.assign({}, remote);
    delete copy.srv;
    return copy;
  }

  /* Слияние входящих изменений в локальную базу. Возвращает число применённых объектов. */
  async function applyRemote(changes) {
    let applied = 0;
    for (const store of STORES) {
      const list = (changes && Array.isArray(changes[store])) ? changes[store] : [];
      if (!list.length) continue;
      const raw = await DB.getAllRaw(store);
      const map = new Map(raw.map((x) => [x.id, x]));
      for (const item of list) {
        if (!item || item.id == null) continue;
        const local = map.get(item.id);
        const ru = Number(item.updatedAt) || 0;
        const lu = local ? (Number(local.updatedAt) || 0) : -1;
        if (local && ru <= lu) continue;
        const obj = stripForStore(store, item);
        /* фото остаются локальными: если в записи с сервера их нет — сохраняем свои */
        if (store === 'records' && local) {
          if ((!obj.photos || !obj.photos.length) && local.photos && local.photos.length) {
            obj.photos = local.photos;
          }
        }
        await DB.putRaw(store, obj);
        map.set(obj.id, obj);
        applied++;
      }
    }
    return applied;
  }

  /* Отклонённые сервером изменения: возвращаем локальную копию к серверному состоянию
     (или удаляем, если серверной записи нет). Возвращает счётчики по причинам:
     total, forbidden (недостаточно прав ключа), stale (на сервере более новая версия). */
  async function applyRejected(list) {
    const out = { total: 0, forbidden: 0, stale: 0 };
    if (!Array.isArray(list) || !list.length) return out;
    for (const rej of list) {
      if (!rej || STORES.indexOf(rej.store) === -1 || rej.id == null) continue;
      if (rej.row && rej.row.id != null) {
        const raw = await DB.getAllRaw(rej.store);
        const local = raw.find((x) => x.id === rej.id) || null;
        const obj = stripForStore(rej.store, rej.row);
        if (rej.store === 'records' && local && (!obj.photos || !obj.photos.length)
          && local.photos && local.photos.length) {
          obj.photos = local.photos;
        }
        await DB.putRaw(rej.store, obj);
      } else {
        await DB.delRaw(rej.store, rej.id);
      }
      out.total++;
      if (rej.reason === 'stale') out.stale++; else out.forbidden++;
    }
    return out;
  }

  function addRejected(a, b) {
    return { total: a.total + b.total, forbidden: a.forbidden + b.forbidden, stale: a.stale + b.stale };
  }

  /* Поля результата синхронизации: общий счётчик rejected + разбивка по причинам */
  function rejectedFields(rej) {
    return { rejected: rej.total, rejectedForbidden: rej.forbidden, rejectedStale: rej.stale };
  }

  /* Очистка «грязных» id, которые реально ушли (объект не изменился, пока шёл запрос) */
  async function clearPushed(snapshots) {
    for (const store of STORES) {
      const ids = Object.keys(snapshots[store] || {});
      if (!ids.length) continue;
      const raw = await DB.getAllRaw(store);
      const map = new Map(raw.map((x) => [x.id, x]));
      const done = [];
      for (const id of ids) {
        const cur = map.get(id);
        if (!cur || (Number(cur.updatedAt) || 0) === snapshots[store][id]) done.push(id);
      }
      DB.clearDirty(store, done);
    }
  }

  /* ---------- Первая синхронизация ----------
     Если в таблице уже есть данные — она источник правды: локальные sections/cabinets/records
     заменяются данными таблицы, ничего не отправляется (старые локальные шкафы/записи с этого
     устройства не уедут в таблицу). Если таблица пустая (первый запуск системы) — заливаем
     в неё локальные данные, как раньше. */
  async function firstSync(cfg) {
    const resp = await requestJson(cfg.url, { v: 1, code: cfg.code, since: null, changes: null, client: clientInfo() });
    if (!resp || !resp.ok) throw serverError(resp);
    const newRole0 = applyNewKey(resp);
    cfg.code = getConfig().code;
    const remoteAll = resp.changes || {};
    const tableCount = STORES.reduce((n, s) => n + (((remoteAll[s] && remoteAll[s].length) || 0)), 0);
    let keyInfo = { role: newRole0 || resp.role || '', name: resp.name || '', section: resp.section || '' };
    let skew = (Number(resp.serverTime) || Date.now()) - Date.now();

    if (tableCount > 0) {
      for (const store of STORES) await DB.clearStore(store);
      DB.clearDirtyAll();
      const recvT = await applyRemote(remoteAll);
      const rejT = await applyRejected(resp.rejected);
      const cursorT = Math.max(0, (Number(resp.serverTime) || Date.now()) - OVERLAP_MS);
      writeState({ cursor: cursorT, lastAt: Date.now(), sent: 0, recv: recvT, lastError: '',
        role: keyInfo.role, name: keyInfo.name, section: keyInfo.section, skew: skew });
      return Object.assign({ sent: 0, recv: recvT, applied: recvT + rejT.total }, rejectedFields(rejT));
    }

    /* таблица пустая: демо-данные убираем, локальные — заливаем */
    for (const store of STORES) {
      const raw = await DB.getAllRaw(store);
      for (const obj of raw) {
        if (obj && obj.demo) await DB.delRaw(store, obj.id);
      }
    }
    const recv0 = await applyRemote(remoteAll);
    let rej = await applyRejected(resp.rejected);
    const changes = { sections: [], cabinets: [], records: [] };
    let sent = 0;
    for (const store of STORES) {
      const raw = await DB.getAllRaw(store);
      for (const obj of raw) {
        if (!obj) continue;
        changes[store].push(stripForSend(store, obj));
        sent++;
      }
    }

    let cursor = Math.max(0, (Number(resp.serverTime) || Date.now()) - OVERLAP_MS);
    let recv = recv0;
    if (sent > 0) {
      const resp2 = await requestJson(cfg.url, { v: 1, code: cfg.code, since: cursor, changes: changes, client: clientInfo() });
      if (!resp2 || !resp2.ok) throw serverError(resp2);
      recv += await applyRemote(resp2.changes || {});
      rej = addRejected(rej, await applyRejected(resp2.rejected));
      const newRole2 = applyNewKey(resp2);
      if (resp2.role) keyInfo = { role: newRole2 || resp2.role, name: resp2.name || '', section: resp2.section || '' };
      skew = (Number(resp2.serverTime) || Date.now()) - Date.now();
      cursor = Math.max(0, (Number(resp2.serverTime) || Date.now()) - OVERLAP_MS);
    }

    DB.clearDirtyAll();
    writeState({ cursor: cursor, lastAt: Date.now(), sent: sent, recv: recv, lastError: '',
      role: keyInfo.role, name: keyInfo.name, section: keyInfo.section, skew: skew });
    return Object.assign({ sent: sent, recv: recv, applied: recv + rej.total }, rejectedFields(rej));
  }

  /* ---------- Обычная синхронизация (по курсору) ---------- */
  async function deltaSync(cfg) {
    const saved = readState();
    const since = Number(saved.cursor) || 0;

    const changes = { sections: [], cabinets: [], records: [] };
    const snapshots = {};
    let sent = 0;
    for (const store of STORES) {
      snapshots[store] = {};
      const ids = DB.getDirty(store);
      if (!ids.length) continue;
      const raw = await DB.getAllRaw(store);
      const map = new Map(raw.map((x) => [x.id, x]));
      for (const id of ids) {
        const obj = map.get(id);
        if (!obj) continue;
        snapshots[store][id] = Number(obj.updatedAt) || 0;
        changes[store].push(stripForSend(store, obj));
        sent++;
      }
    }

    const resp = await requestJson(cfg.url, { v: 1, code: cfg.code, since: since, changes: changes, client: clientInfo() });
    if (!resp || !resp.ok) throw serverError(resp);

    await clearPushed(snapshots);
    const recv = await applyRemote(resp.changes || {});
    const rej = await applyRejected(resp.rejected);
    const newRole = applyNewKey(resp);
    const cursor = Math.max(0, (Number(resp.serverTime) || Date.now()) - OVERLAP_MS);
    const prev = readState();
    writeState({ cursor: cursor, lastAt: Date.now(), sent: sent, recv: recv, lastError: '',
      role: newRole || resp.role || prev.role || '',
      name: resp.name || prev.name || '',
      section: resp.section || prev.section || '',
      skew: (Number(resp.serverTime) || Date.now()) - Date.now() });
    return Object.assign({ sent: sent, recv: recv, applied: recv + rej.total }, rejectedFields(rej));
  }

  /* ---------- Действия администратора (лист _devices, _keys) ---------- */
  async function adminRequest(action, params) {
    const cfg = getConfig();
    if (!cfg.url || !cfg.code) throw new Error('Синхронизация не настроена');
    if (global.navigator && global.navigator.onLine === false) {
      throw new Error('Нет подключения к интернету');
    }
    const payload = Object.assign({ v: 1, code: cfg.code, action: action, clientId: getDeviceId() }, params || {});
    const resp = await requestJson(cfg.url, payload);
    if (!resp || !resp.ok) throw serverError(resp);
    return resp;
  }

  /* Вход администратора по логину и паролю: сервер проверяет и возвращает админ-ключ */
  async function adminLogin(login, password) {
    const cfg = getConfig();
    if (!cfg.url) throw new Error('Не указан адрес сервера');
    if (global.navigator && global.navigator.onLine === false) {
      throw new Error('Нет подключения к интернету');
    }
    const resp = await requestJson(cfg.url, { v: 1, action: 'admin_login', login: String(login || ''), password: String(password || '') });
    if (!resp || !resp.ok) throw serverError(resp);
    return resp;
  }

  function adminSetCredentials(login, password) {
    return adminRequest('admin_set_credentials', { login: String(login || ''), password: String(password || '') });
  }

  function usersList() { return adminRequest('users_list', {}); }
  function userCreate(name, section, role) {
    return adminRequest('user_create', { name: String(name || ''), section: String(section || ''), role: String(role || '') });
  }
  function userSetRole(deviceId, role) { return adminRequest('user_set_role', { deviceId: String(deviceId || ''), role: String(role || '') }); }
  function userSetBlocked(deviceId, blocked) { return adminRequest('user_set_blocked', { deviceId: String(deviceId || ''), blocked: !!blocked }); }
  function userDelete(deviceId) { return adminRequest('user_delete', { deviceId: String(deviceId || '') }); }
  function keyDelete(key) { return adminRequest('key_delete', { key: String(key || '') }); }

  /* ---------- Запуск синхронизации ---------- */
  async function doSync() {
    const cfg = getConfig();
    if (!cfg.url || !cfg.code) throw new Error('Синхронизация не настроена');
    if (global.navigator && global.navigator.onLine === false) {
      throw new Error('Нет подключения к интернету');
    }
    const saved = readState();
    const first = (typeof saved.cursor !== 'number');
    return first ? await firstSync(cfg) : await deltaSync(cfg);
  }

  function syncNow() {
    if (running) { again = true; return running; }
    lastAttemptAt = Date.now();
    running = (async () => {
      phase = 'syncing';
      emitStatus();
      try {
        const res = await doSync();
        phase = 'ok';
        lastError = '';
        lastSent = res.sent || 0;
        lastRecv = res.recv || 0;
        emitStatus();
        if (res.rejected > 0) {
          const why = [];
          if (res.rejectedForbidden > 0) why.push('недостаточно прав ключа: ' + res.rejectedForbidden);
          if (res.rejectedStale > 0) {
            why.push('на сервере более новая версия: ' + res.rejectedStale + ' — данные обновлены, повторите правку');
          }
          emitNotice('Сервер отклонил изменений: ' + res.rejected
            + (why.length ? ' (' + why.join('; ') + ')' : ''));
        }
        if (res.applied > 0) await fireDataChanged();
        return res;
      } catch (err) {
        phase = 'error';
        lastError = (err && err.message) ? err.message : String(err);
        const st = readState();
        st.lastError = lastError;
        writeState(st);
        emitStatus();
        throw err;
      } finally {
        running = null;
        if (again) {
          again = false;
          scheduleSoon(500);
        }
      }
    })();
    return running;
  }

  function scheduleSoon(ms) {
    if (!isConfigured()) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!isConfigured()) return;
      if (global.navigator && global.navigator.onLine === false) return;
      syncNow().catch(() => { /* статус уже обновлён */ });
    }, ms);
  }

  function autoSync() {
    if (!isConfigured()) return;
    if (!running && Date.now() - lastAttemptAt < THROTTLE_MS) return;
    scheduleSoon(0);
  }

  function start() {
    if (started) return;
    started = true;
    global.addEventListener('online', () => { if (isConfigured()) scheduleSoon(1000); });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') autoSync();
    });
    global.addEventListener('fj:localchange', () => { if (isConfigured()) scheduleSoon(DEBOUNCE_MS); });
    setInterval(() => {
      if (document.visibilityState === 'visible') autoSync();
    }, AUTO_INTERVAL_MS);
    if (isConfigured()) scheduleSoon(400);
  }

  global.Sync = {
    getConfig, setConfig, clearConfig, isConfigured,
    getStatus, onStatus, onData, onNotice,
    syncNow, start, pendingCount,
    getDeviceId, clientInfo,
    adminLogin, adminSetCredentials,
    usersList, userCreate, userSetRole, userSetBlocked, userDelete, keyDelete,
    /* для тестов */
    _requestJson: requestJson
  };
})(window);

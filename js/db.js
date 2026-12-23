/* db.js — хранилище данных: IndexedDB с фолбэком на localStorage.
   API: DB.getAll(store), DB.getAllRaw(store), DB.put(store, obj), DB.putRaw(store, obj),
        DB.del(store, id), DB.delRaw(store, id), DB.getDirty(store), DB.clearDirty(store, ids),
        DB.clearDirtyAll(), DB.migrate(), DB.seedIfEmpty(), DB.uid(), DB.isIdb()

   Синхронизация: put/del проставляют updatedAt и помечают объект «грязным»
   (список id в localStorage, ключ fj_dirty_<store>); удаление пишется «надгробием»
   { id, deleted: true, updatedAt } — чтобы удаление доехало до других устройств.
   getAll не отдаёт удалённые; getAllRaw отдаёт всё (для синхронизации). */
(function (global) {
  'use strict';

  const DB_NAME = 'fault-journal';
  const DB_VERSION = 1;
  const STORES = ['sections', 'cabinets', 'records'];
  const LS_PREFIX = 'fj_data_';
  const LS_DIRTY = 'fj_dirty_';

  let dbPromise = null;
  let useIdb = typeof indexedDB !== 'undefined';

  function openIdb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      let req;
      try {
        req = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (e) {
        reject(e);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        STORES.forEach((name) => {
          if (!db.objectStoreNames.contains(name)) {
            db.createObjectStore(name, { keyPath: 'id' });
          }
        });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open error'));
    }).catch((err) => {
      console.warn('[DB] IndexedDB недоступна, используется localStorage:', err);
      useIdb = false;
      return null;
    });
    return dbPromise;
  }

  function idbRequest(mode, store, fn) {
    return openIdb().then((db) => new Promise((resolve, reject) => {
      if (!db) { resolve(undefined); return; }
      let tx, req;
      try {
        tx = db.transaction(store, mode);
        req = fn(tx.objectStore(store));
      } catch (e) {
        reject(e);
        return;
      }
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = () => reject(tx.error || (req && req.error) || new Error('TX error'));
      tx.onabort = () => reject(tx.error || new Error('TX aborted'));
    }));
  }

  function lsRead(store) {
    try {
      return JSON.parse(localStorage.getItem(LS_PREFIX + store) || '[]');
    } catch (e) {
      return [];
    }
  }

  function lsWrite(store, arr) {
    localStorage.setItem(LS_PREFIX + store, JSON.stringify(arr));
  }

  /* Все объекты хранилища, включая «надгробия» (deleted: true) */
  async function getAllRaw(store) {
    if (useIdb) {
      try {
        const db = await openIdb();
        if (db) return (await idbRequest('readonly', store, (os) => os.getAll())) || [];
      } catch (e) {
        console.warn('[DB] getAllRaw:', e);
        useIdb = false;
      }
    }
    return lsRead(store);
  }

  /* Объекты хранилища без удалённых — это видят экраны приложения */
  async function getAll(store) {
    const arr = await getAllRaw(store);
    return arr.filter((x) => x && !x.deleted);
  }

  /* ---------- Отметка локальных изменений ---------- */
  function markDirty(store, id) {
    if (STORES.indexOf(store) === -1) return;
    try {
      const cur = JSON.parse(localStorage.getItem(LS_DIRTY + store) || '[]');
      const list = Array.isArray(cur) ? cur : [];
      if (list.indexOf(id) === -1) {
        list.push(id);
        localStorage.setItem(LS_DIRTY + store, JSON.stringify(list));
      }
    } catch (e) { /* ignore */ }
    try { global.dispatchEvent(new CustomEvent('fj:localchange')); } catch (e) { /* ignore */ }
  }

  function getDirty(store) {
    try {
      const cur = JSON.parse(localStorage.getItem(LS_DIRTY + store) || '[]');
      return Array.isArray(cur) ? cur : [];
    } catch (e) {
      return [];
    }
  }

  function clearDirty(store, ids) {
    if (!ids || !ids.length) return;
    try {
      const rest = getDirty(store).filter((id) => ids.indexOf(id) === -1);
      localStorage.setItem(LS_DIRTY + store, JSON.stringify(rest));
    } catch (e) { /* ignore */ }
  }

  function clearDirtyAll() {
    STORES.forEach((s) => {
      try { localStorage.removeItem(LS_DIRTY + s); } catch (e) { /* ignore */ }
    });
  }

  /* ---------- Низкоуровневая запись/удаление (без отметок) ---------- */
  async function writeRaw(store, obj) {
    if (useIdb) {
      try {
        const db = await openIdb();
        if (db) {
          await idbRequest('readwrite', store, (os) => os.put(obj));
          return obj;
        }
      } catch (e) {
        console.warn('[DB] put:', e);
        useIdb = false;
      }
    }
    const all = lsRead(store);
    const idx = all.findIndex((x) => x.id === obj.id);
    if (idx >= 0) all[idx] = obj; else all.push(obj);
    lsWrite(store, all);
    return obj;
  }

  async function removeRaw(store, id) {
    if (useIdb) {
      try {
        const db = await openIdb();
        if (db) {
          await idbRequest('readwrite', store, (os) => os.delete(id));
          return;
        }
      } catch (e) {
        console.warn('[DB] del:', e);
        useIdb = false;
      }
    }
    lsWrite(store, lsRead(store).filter((x) => x.id !== id));
  }

  /* Обычная запись: проставляет updatedAt (если нет), снимает признак демо-данных,
     помечает объект изменённым для синхронизации */
  async function put(store, obj) {
    if (!obj || obj.id == null) throw new Error('DB.put: отсутствует id');
    if (!obj.updatedAt) obj.updatedAt = Date.now();
    if (obj.demo) { try { delete obj.demo; } catch (e) { /* ignore */ } }
    await writeRaw(store, obj);
    markDirty(store, obj.id);
    return obj;
  }

  /* Запись из синхронизации: как есть, без простановки времени и пометки «грязный» */
  async function putRaw(store, obj) {
    return writeRaw(store, obj);
  }

  /* Удаление: пишем «надгробие», чтобы удаление доехало до других устройств */
  async function del(store, id) {
    await writeRaw(store, { id: id, deleted: true, updatedAt: Date.now() });
    markDirty(store, id);
  }

  /* Физическое удаление без надгробия (чистка демо-данных, служебные нужды) */
  async function delRaw(store, id) {
    await removeRaw(store, id);
  }

  /* Полная очистка хранилища (первая синхронизация с непустой таблицей: таблица — источник правды) */
  async function clearStore(store) {
    if (useIdb) {
      try {
        const db = await openIdb();
        if (db) {
          await idbRequest('readwrite', store, (os) => os.clear());
          return;
        }
      } catch (e) {
        console.warn('[DB] clear:', e);
        useIdb = false;
      }
    }
    lsWrite(store, []);
  }

  /* Разовая миграция: старым объектам без updatedAt проставляем время
     (createdAt, если есть), чтобы синхронизация могла их сравнивать */
  async function migrate() {
    for (const store of STORES) {
      const raw = await getAllRaw(store);
      for (const obj of raw) {
        if (obj && !obj.updatedAt) {
          obj.updatedAt = obj.createdAt || Date.now();
          await writeRaw(store, obj);
        }
      }
    }
  }

  function uid() {
    if (global.crypto && typeof crypto.randomUUID === 'function') {
      try { return crypto.randomUUID(); } catch (e) { /* ignore */ }
    }
    let s = '';
    for (let i = 0; i < 32; i++) s += Math.floor(Math.random() * 16).toString(16);
    return s.slice(0, 8) + '-' + s.slice(8, 12) + '-' + s.slice(12, 16) + '-' + s.slice(16, 20) + '-' + s.slice(20);
  }

  /* Первичное наполнение демо-данными (только если база пуста).
     Демо-объекты помечаются demo: true и не синхронизируются: при первом же
     подключении синхронизации они убираются (в таблицу попадает только
     реальная база), а любая правка пользователя снимает пометку demo. */
  async function seedIfEmpty() {
    const sections = await getAllRaw('sections');
    const cabinets = await getAllRaw('cabinets');
    const records = await getAllRaw('records');
    if (sections.length || cabinets.length || records.length) return false;

    const now = Date.now();
    const hour = 3600000;
    const day = 86400000;

    const s1 = { id: uid(), demo: true, updatedAt: now, name: 'Цех №1 — сборка', code: 'Ц1', responsible: 'Иванов А.П.', active: true };
    const s2 = { id: uid(), demo: true, updatedAt: now, name: 'Насосная станция', code: 'НС', responsible: 'Петров С.В.', active: true };

    const c1 = { id: uid(), demo: true, updatedAt: now, code: 'ЩС-12', sectionId: s1.id, location: '2 этаж, у входа в щитовую', note: '', qrToken: 'FJ-DEMO001' };
    const c2 = { id: uid(), demo: true, updatedAt: now, code: 'ВРУ-1', sectionId: s1.id, location: '1 этаж, электрощитовая у ворот', note: '', qrToken: 'FJ-DEMO002' };
    const c3 = { id: uid(), demo: true, updatedAt: now, code: 'ЩН-3', sectionId: s2.id, location: 'подвал, у насосов', note: '', qrToken: 'FJ-DEMO003' };

    const r1 = {
      id: uid(),
      demo: true,
      createdAt: now - 3 * hour,
      updatedAt: now - 3 * hour,
      sectionId: s1.id,
      sectionName: s1.name,
      cabinetId: c1.id,
      cabinetCode: c1.code,
      location: c1.location,
      type: 'accident',
      severity: 'high',
      description: 'Сработал автомат QF4, обесточена линия упаковки. Ощущается запах горелой изоляции.',
      solution: '',
      photos: [],
      status: 'open',
      author: 'Иванов А.П.',
      fixedAt: null,
      comments: [],
      history: [{ at: now - 3 * hour, text: 'Запись создана' }]
    };

    const t2 = now - 2 * day;
    const r2 = {
      id: uid(),
      demo: true,
      createdAt: t2,
      updatedAt: t2 + 80 * 60000,
      sectionId: s1.id,
      sectionName: s1.name,
      cabinetId: c2.id,
      cabinetCode: c2.code,
      location: c2.location,
      type: 'fault',
      severity: 'medium',
      description: 'Не горит освещение щитовой — неисправен выключатель у входа.',
      solution: 'Заменил выключатель у входа, протянул клеммы, проверил освещение.',
      photos: [],
      status: 'fixed',
      author: 'Петров С.В.',
      fixedAt: t2 + 80 * 60000,
      comments: [],
      history: [
        { at: t2, text: 'Запись создана' },
        { at: t2 + 80 * 60000, text: 'Статус: Устранена' }
      ]
    };

    /* putRaw: демо-данные не попадают в список «грязных» и не уедут в таблицу */
    await putRaw('sections', s1);
    await putRaw('sections', s2);
    await putRaw('cabinets', c1);
    await putRaw('cabinets', c2);
    await putRaw('cabinets', c3);
    await putRaw('records', r1);
    await putRaw('records', r2);
    return true;
  }


  global.DB = {
    getAll, getAllRaw, put, putRaw, del, delRaw, clearStore,
    getDirty, clearDirty, clearDirtyAll, migrate,
    seedIfEmpty, uid, isIdb: () => useIdb
  };
})(window);

/**
 * Оперативный журнал — синхронизация с Google Таблицей (Google Apps Script).
 *
 * Как подключить (подробно — в README, раздел «Синхронизация с Google Таблицей»):
 *   1. Создайте Google Таблицу (она будет общей базой журнала).
 *   2. Расширения → Apps Script → вставьте этот файл (Code.gs).
 *   3. В редакторе скрипта выберите функцию setup и нажмите «Выполнить» (один раз).
 *      Она создаст листы sections / cabinets / records / _meta / _keys и сгенерирует
 *      ключи по ролям — на листе _keys (колонки key | role | name | active).
 *      Посмотреть ключи позже: функция showKeys (ключ администратора — ещё и _meta!B2).
 *   4. Развернуть → Новое развёртывание → тип «Веб-приложение»:
 *        «Запуск от имени» — я (владелец таблицы),
 *        «Доступ» — все (Anyone).
 *      Скопируйте URL вида https://script.google.com/macros/s/…/exec.
 *   5. В приложении: Сводка → «Синхронизация с Google Таблицей» → вставьте URL и ключ
 *      нужной роли с листа _keys (admin / executor / operator).
 *
 * Протокол — один JSON на запрос:
 *   запрос: { v:1, code, since, changes:{sections:[],cabinets:[],records:[]} }
 *   ответ:  { ok:true, serverTime, changes:{...} }  либо  { ok:false, error:'…' }
 *   since = null — вернуть всё (первая синхронизация).
 *   Слияние: побеждает более поздний updatedAt; удаления — надгробия deleted:true.
 *   Служебная колонка srv (серверное время записи) — по ней клиент тянет изменения.
 */

var SYNC_CODE_PROP = 'SYNC_CODE';
var STORES = ['sections', 'cabinets', 'records'];

var SCHEMA = {
  sections: ['id', 'name', 'code', 'responsible', 'active', 'updatedAt', 'deleted', 'srv'],
  cabinets: ['id', 'code', 'sectionId', 'location', 'note', 'qrToken', 'updatedAt', 'deleted', 'srv'],
  records: ['id', 'createdAt', 'updatedAt', 'sectionId', 'sectionName', 'cabinetId', 'cabinetCode',
            'location', 'type', 'severity', 'description', 'solution', 'photos', 'status', 'author',
            'fixedAt', 'comments', 'history', 'deleted', 'srv']
};

var JSON_FIELDS = { photos: true, comments: true, history: true };
var BOOL_FIELDS = { active: true, deleted: true };
var NUM_FIELDS = { createdAt: true, updatedAt: true, fixedAt: true, srv: true };

/* ---------- Ключи доступа по ролям (лист _keys: key | role | name | active | section) ----------
   Роль ключа определяет, что можно менять через API:
     admin    — всё (создавать, менять, удалять);
     executor — создавать записи; менять у существующих записей только «Что сделано»,
                статус, fixedAt, комментарии, историю; удалять нельзя;
     operator — только создавать заявки/записи (и новые участки/шкафы из формы);
                менять существующие записи, участки и шкафы нельзя.
   Личный ключ = «аккаунт»: name (имя сотрудника, обновляется из профиля устройства)
   и section (участок) — по ним приложение восстанавливает профиль после переустановки.
   Ключ администратора продублирован на листе _meta (B2) — для совместимости. */
var KEYS_SHEET = '_keys';
var KEY_HEADER = ['key', 'role', 'name', 'active', 'section'];
var RECORD_FROZEN_FIELDS = ['id', 'createdAt', 'sectionId', 'sectionName', 'cabinetId', 'cabinetCode',
                            'location', 'type', 'severity', 'description', 'author', 'photos'];

/* ---------- Устройства (лист _devices): кто подключён и с какой ролью ----------
   Заполняется при каждой синхронизации по блоку client в запросе.
   Колонки: deviceId, name, section, key, role, keyName, platform, appVersion,
            firstSeen, lastSeen, blocked, newKey
   newKey — отложенный новый ключ (выдаётся администратором при смене роли):
   сервер отдаёт его устройству в ответе на следующую синхронизацию и очищает. */
var DEVICES_SHEET = '_devices';
var DEVICE_HEADER = ['deviceId', 'name', 'section', 'key', 'role', 'keyName', 'platform', 'appVersion',
                     'firstSeen', 'lastSeen', 'blocked', 'newKey'];

/* ---------- Аудит (лист _audit): кто, каким ключом и с какого устройства менял данные ----------
   Append-only журнал. Строка добавляется на каждое принятое или отклонённое изменение,
   пришедшее через API, и на действия администратора. Клиенты этот лист не читают и не меняют;
   колонка op: create | update | delete | rejected | stale | set_role:<роль> | block | unblock
               | create_user:<роль>. */
var AUDIT_SHEET = '_audit';
var AUDIT_HEADER = ['at', 'keyName', 'role', 'deviceId', 'deviceName', 'store', 'id', 'op'];

/* ================= HTTP ================= */

function doPost(e) {
  try {
    var payload = null;
    try { payload = JSON.parse(e.postData.contents); } catch (err) { payload = null; }
    return jsonOut(handle(payload), null);
  } catch (err) {
    return jsonOut({ ok: false, error: 'internal', message: String(err) }, null);
  }
}

/* GET используется для проверки в браузере и как запасной JSONP-транспорт
   (?cb=имяФункции&p=<url-encoded JSON запроса>). */
function doGet(e) {
  var params = (e && e.parameter) || {};
  var cb = params.cb || null;
  try {
    var resp;
    if (params.p) {
      var payload = null;
      try { payload = JSON.parse(params.p); } catch (err) { payload = null; }
      resp = handle(payload);
    } else {
      resp = { ok: true, service: 'fault-journal-sync', version: 1, time: Date.now() };
    }
    return jsonOut(resp, cb);
  } catch (err) {
    return jsonOut({ ok: false, error: 'internal', message: String(err) }, cb);
  }
}

function jsonOut(obj, cb) {
  var text = JSON.stringify(obj);
  /* имя JSONP-функции — только безопасный идентификатор (иначе отвечаем обычным JSON) */
  if (cb && /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(String(cb))) {
    return ContentService.createTextOutput(cb + '(' + text + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(text).setMimeType(ContentService.MimeType.JSON);
}

/* ================= Настройка (запустить один раз из редактора) ================= */

function setup() {
  var ss = getBoundSpreadsheet();
  for (var i = 0; i < STORES.length; i++) ensureSheet(ss, STORES[i]);
  var meta = ensureMeta(ss);
  var code = meta.getRange(2, 2).getValue();
  if (!code) {
    code = Utilities.getUuid().replace(/-/g, '').slice(0, 16);
    meta.getRange(2, 1).setValue('sync_code');
    meta.getRange(2, 2).setValue(code);
  } else {
    code = String(code);
  }
  setupKeys(ss, code);
  ensureDevices(ss);
  SpreadsheetApp.flush();
  var text = keysText(ss);
  Logger.log('Готово. Ключи синхронизации (лист _keys):\n' + text);
  try {
    SpreadsheetApp.getUi().alert(
      'Готово!\n\nКлючи синхронизации (лист _keys):\n' + text
      + '\n\nКаждому устройству — свой ключ: администратору ключ роли admin,'
      + ' исполнителю — executor, мастеру цеха — operator.'
      + '\nКлюч администратора продублирован на листе _meta (ячейка B2).'
      + '\n\nТеперь: Развернуть → Новое развёртывание → Веб-приложение'
      + ' (запуск: от имени меня; доступ: все). Скопируйте URL и вставьте'
      + ' его в приложении вместе с нужным ключом.'
    );
  } catch (e) {
    Logger.log('Окно сообщения недоступно (' + e + ') — ключи выше, в Журнале выполнения.');
  }
  return code;
}

/* Показать ключи синхронизации (все, с ролями) — выполнить из редактора */
function showKeys() {
  var ss = getBoundSpreadsheet();
  var text = keysText(ss);
  Logger.log('Ключи синхронизации (лист _keys):\n' + text);
  try {
    SpreadsheetApp.getUi().alert('Ключи синхронизации (лист _keys):\n\n' + text);
  } catch (e) { /* окно недоступно — смотрите Журнал выполнения */ }
  return text;
}

/* Показать код синхронизации ещё раз (если потеряли):
   выберите функцию showCode и нажмите Выполнить — код будет в Журнале выполнения. */
function showCode() {
  var ss = getBoundSpreadsheet();
  var code = getSyncCode(ss);
  Logger.log('Код синхронизации: ' + (code || '(не создан — выполните функцию setup)'));
  try {
    SpreadsheetApp.getUi().alert(code
      ? ('Код синхронизации: ' + code + '\n\nОн же сохранён на листе _meta, ячейка B2.')
      : 'Код ещё не создан. Выполните функцию setup.');
  } catch (e) { /* окно недоступно — смотрите Журнал выполнения */ }
  return code;
}

/* Таблица, к которой привязан скрипт; понятная ошибка, если проект создан отдельно */
function getBoundSpreadsheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) {
    throw new Error('Скрипт не привязан к таблице. Откройте нужную Google Таблицу, затем Расширения → Apps Script и вставьте Code.gs в проект, созданный из таблицы (не отдельный скрипт на script.google.com).');
  }
  return ss;
}

function ensureMeta(ss) {
  var sh = ss.getSheetByName('_meta');
  if (!sh) sh = ss.insertSheet('_meta');
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, 2).setValues([['key', 'value']]);
  }
  return sh;
}

function getSyncCode(ss) {
  var sh = ss.getSheetByName('_meta');
  if (sh) {
    var v = sh.getRange(2, 2).getValue();
    if (v) return String(v);
  }
  var fromProps = PropertiesService.getScriptProperties().getProperty(SYNC_CODE_PROP);
  return fromProps ? String(fromProps) : '';
}

/* ================= Ключи и права ================= */

function isActiveCell(v) {
  if (v === false || v === 0) return false;
  var s = String(v == null ? '' : v).toLowerCase();
  return !(s === 'false' || s === '0' || s === 'нет' || s === 'no');
}

function normRole(role) {
  var r = String(role == null ? '' : role).trim().toLowerCase();
  if (r === 'admin' || r === 'админ' || r === 'администратор') return 'admin';
  if (r === 'executor' || r === 'исполнитель') return 'executor';
  if (r === 'operator' || r === 'мастер' || r === 'мастер цеха') return 'operator';
  return '';
}

function ensureKeys(ss) {
  var sh = ss.getSheetByName(KEYS_SHEET);
  if (!sh) {
    sh = ss.insertSheet(KEYS_SHEET);
    sh.getRange(1, 1, 1, KEY_HEADER.length).setValues([KEY_HEADER]);
    return sh;
  }
  var first = sh.getRange(1, 1, 1, KEY_HEADER.length).getValues()[0];
  var same = true;
  for (var i = 0; i < KEY_HEADER.length; i++) {
    if (String(first[i]) !== KEY_HEADER[i]) { same = false; break; }
  }
  if (!same) sh.getRange(1, 1, 1, KEY_HEADER.length).setValues([KEY_HEADER]);
  return sh;
}

function newKey() {
  return Utilities.getUuid().replace(/-/g, '').slice(0, 16);
}

/* Создаёт (при необходимости) ключи для трёх ролей. Существующие ключи не меняет. */
function setupKeys(ss, adminCode) {
  var sh = ensureKeys(ss);
  var values = sh.getDataRange().getValues();
  var have = { admin: false, executor: false, operator: false };
  var adminPresent = false;
  for (var r = 1; r < values.length; r++) {
    var k = values[r][0];
    if (k === '' || k === null || k === undefined) continue;
    if (!isActiveCell(values[r][3])) continue;
    var role = normRole(values[r][1]);
    if (role) have[role] = true;
    if (String(k) === String(adminCode)) adminPresent = true;
  }
  if (!adminPresent) sh.appendRow([adminCode, 'admin', 'Администратор', true, '']);
  if (!have.executor) sh.appendRow([newKey(), 'executor', 'Исполнитель', true, '']);
  if (!have.operator) sh.appendRow([newKey(), 'operator', 'Мастер цеха', true, '']);
  return sh;
}

/* Текстовая сводка ключей для журнала/окна */
function keysText(ss) {
  var sh = ss.getSheetByName(KEYS_SHEET);
  if (!sh) return '(лист _keys не создан — выполните setup)';
  var values = sh.getDataRange().getValues();
  var lines = [];
  for (var r = 1; r < values.length; r++) {
    var k = values[r][0];
    if (k === '' || k === null || k === undefined) continue;
    var role = normRole(values[r][1]) || String(values[r][1] || '');
    var nm = '';
    if (values[r][2] || values[r][4]) {
      nm = ' (' + String(values[r][2] || '')
        + (values[r][4] ? (values[r][2] ? ' · ' : '') + String(values[r][4]) : '') + ')';
    }
    var off = isActiveCell(values[r][3]) ? '' : '  [ОТКЛЮЧЁН]';
    lines.push(String(k) + '  —  ' + role + nm + off);
  }
  return lines.length ? lines.join('\n') : '(ключей нет — выполните setup)';
}

/* Ищет ключ на листе _keys; для старых установок ключ из _meta!B2 = администратор */
function getKeyInfo(ss, code) {
  if (!code) return null;
  var sh = ss.getSheetByName(KEYS_SHEET);
  if (sh) {
    var values = sh.getDataRange().getValues();
    for (var r = 1; r < values.length; r++) {
      var k = values[r][0];
      if (k === '' || k === null || k === undefined) continue;
      if (String(k) !== code) continue;
      if (!isActiveCell(values[r][3])) return null;
      var role = normRole(values[r][1]);
      if (!role) return null;
      return { role: role, name: String(values[r][2] || ''), section: String(values[r][4] || '') };
    }
  }
  var metaCode = getSyncCode(ss);
  if (metaCode && String(metaCode) === code) {
    return { role: 'admin', name: 'Администратор', section: '' };
  }
  return null;
}

function normVal(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return v;
}

/* Что роли можно менять:
   - admin: всё;
   - executor: новые записи/участки/шкафы; у существующих записей — только
     «Что сделано"/статус/комментарии/история (остальные поля менять нельзя); удалять нельзя;
   - operator: только новое (заявки, новые участки/шкафы), существующее не менять. */
function canApply(role, store, existing, item) {
  var isDelete = !!item.deleted;
  if (role === 'admin') return true;
  if (store === 'sections' || store === 'cabinets') {
    if (isDelete) return false;
    return !existing;
  }
  if (store === 'records') {
    if (isDelete) return false;
    if (!existing) return true;
    if (existing.deleted) return false;
    if (role === 'operator') return false;
    if (role === 'executor') {
      for (var i = 0; i < RECORD_FROZEN_FIELDS.length; i++) {
        var f = RECORD_FROZEN_FIELDS[i];
        if (String(normVal(item[f])) !== String(normVal(existing[f]))) return false;
      }
      return true;
    }
    return false;
  }
  return false;
}

/* ================= Устройства: учёт при синхронизации ================= */

function isTrueCell(v) {
  if (v === true || v === 1) return true;
  if (v === false || v === 0) return false;
  var s = String(v == null ? '' : v).toLowerCase();
  return s === 'true' || s === '1' || s === 'да' || s === 'yes';
}

function ensureDevices(ss) {
  var sh = ss.getSheetByName(DEVICES_SHEET);
  if (!sh) {
    sh = ss.insertSheet(DEVICES_SHEET);
    sh.getRange(1, 1, 1, DEVICE_HEADER.length).setValues([DEVICE_HEADER]);
    return sh;
  }
  var first = sh.getRange(1, 1, 1, DEVICE_HEADER.length).getValues()[0];
  var same = true;
  for (var i = 0; i < DEVICE_HEADER.length; i++) {
    if (String(first[i]) !== DEVICE_HEADER[i]) { same = false; break; }
  }
  if (!same) sh.getRange(1, 1, 1, DEVICE_HEADER.length).setValues([DEVICE_HEADER]);
  return sh;
}

/* Обновляет строку устройства по данным синхронизации; возвращает {index, row} */
function trackDevice(ss, code, info, client) {
  if (!client || !client.id) return null;
  var sh = ensureDevices(ss);
  var values = sh.getDataRange().getValues();
  var id = String(client.id);
  var now = Date.now();
  var name = String(client.name || '').trim();
  var section = String(client.section || '').trim();
  var platform = String(client.platform || '').trim();
  var ver = String(client.appVersion || '').trim();
  var i;
  for (i = 1; i < values.length; i++) {
    if (String(values[i][0]) === id) break;
  }
  if (i < values.length) {
    var row = values[i].slice(0);
    while (row.length < DEVICE_HEADER.length) row.push('');
    if (name) row[1] = name;
    if (section) row[2] = section;
    row[3] = code;
    if (!row[11]) row[4] = info.role; /* пока не назначен новый ключ — роль по текущему */
    row[5] = info.name;
    if (platform) row[6] = platform;
    if (ver) row[7] = ver;
    row[9] = now;
    sh.getRange(i + 1, 1, 1, DEVICE_HEADER.length).setValues([row]);
    return { index: i, row: row };
  }
  var created = [id, name, section, code, info.role, info.name, platform, ver, now, now, false, ''];
  sh.getRange(values.length + 1, 1, 1, DEVICE_HEADER.length).setValues([created]);
  return { index: values.length, row: created };
}

/* Аккаунт: имя и участок из профиля устройства записываем в строку его ключа в _keys.
   Ключ становится «аккаунтом»: после переустановки приложение восстановит имя и участок. */
function trackAccount(ss, code, client) {
  if (!code || !client) return;
  var name = String(client.name || '').trim();
  var section = String(client.section || '').trim();
  if (!name && !section) return;
  var sh = ss.getSheetByName(KEYS_SHEET);
  if (!sh) return;
  var values = sh.getDataRange().getValues();
  for (var r = 1; r < values.length; r++) {
    if (String(values[r][0]) !== String(code)) continue;
    var row = values[r].slice(0);
    while (row.length < KEY_HEADER.length) row.push('');
    var changed = false;
    if (name && String(row[2] || '') !== name) { row[2] = name; changed = true; }
    if (section && String(row[4] || '') !== section) { row[4] = section; changed = true; }
    if (changed) sh.getRange(r + 1, 1, 1, KEY_HEADER.length).setValues([row]);
    return;
  }
}

/* ================= Аудит: лист _audit ================= */

function ensureAudit(ss) {
  var sh = ss.getSheetByName(AUDIT_SHEET);
  if (!sh) {
    sh = ss.insertSheet(AUDIT_SHEET);
    sh.getRange(1, 1, 1, AUDIT_HEADER.length).setValues([AUDIT_HEADER]);
    return sh;
  }
  var first = sh.getRange(1, 1, 1, AUDIT_HEADER.length).getValues()[0];
  var same = true;
  for (var i = 0; i < AUDIT_HEADER.length; i++) {
    if (String(first[i]) !== AUDIT_HEADER[i]) { same = false; break; }
  }
  if (!same) sh.getRange(1, 1, 1, AUDIT_HEADER.length).setValues([AUDIT_HEADER]);
  return sh;
}

/* Строка аудита: at, keyName, role, deviceId, deviceName, store, id, op */
function auditRow(at, info, role, dev, store, id, op) {
  var deviceId = (dev && dev.row && dev.row[0]) ? String(dev.row[0]) : '';
  var deviceName = (dev && dev.row && dev.row[1]) ? String(dev.row[1]) : '';
  return [at, (info && info.name) ? String(info.name) : '', String(role || ''), deviceId, deviceName,
          String(store), String(id), String(op)];
}

function appendAudit(ss, rows) {
  if (!rows || !rows.length) return;
  var sh = ensureAudit(ss);
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, AUDIT_HEADER.length).setValues(rows);
}

/* ================= Действия администратора (payload.action) ================= */

function handleAction(ss, info, role, payload) {
  var action = String(payload.action || '');
  if (role !== 'admin') return { ok: false, error: 'forbidden' };
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return { ok: false, error: 'busy' };
  try {
    if (action === 'users_list') return actionUsersList(ss);
    if (action === 'user_create') return actionUserCreate(ss, info, payload);
    if (action === 'user_set_role') return actionUserSetRole(ss, info, payload);
    if (action === 'user_set_blocked') return actionUserSetBlocked(ss, info, payload);
    return { ok: false, error: 'bad_request' };
  } finally {
    lock.releaseLock();
  }
}

function actionUsersList(ss) {
  var users = [];
  var dsh = ss.getSheetByName(DEVICES_SHEET);
  if (dsh) {
    var dv = dsh.getDataRange().getValues();
    for (var i = 1; i < dv.length; i++) {
      if (!dv[i][0]) continue;
      users.push({
        deviceId: String(dv[i][0]),
        name: String(dv[i][1] || ''),
        section: String(dv[i][2] || ''),
        role: String(dv[i][4] || ''),
        keyName: String(dv[i][5] || ''),
        platform: String(dv[i][6] || ''),
        appVersion: String(dv[i][7] || ''),
        firstSeen: Number(dv[i][8]) || 0,
        lastSeen: Number(dv[i][9]) || 0,
        blocked: isTrueCell(dv[i][10]),
        pendingRole: !!dv[i][11]
      });
    }
  }
  var keys = [];
  var ksh = ss.getSheetByName(KEYS_SHEET);
  if (ksh) {
    var kv = ksh.getDataRange().getValues();
    for (var r = 1; r < kv.length; r++) {
      if (!kv[r][0]) continue;
      keys.push({
        key: String(kv[r][0]),
        role: normRole(kv[r][1]) || String(kv[r][1] || ''),
        name: String(kv[r][2] || ''),
        active: isActiveCell(kv[r][3]),
        section: String(kv[r][4] || '')
      });
    }
  }
  return { ok: true, users: users, keys: keys, serverTime: Date.now() };
}

/* Новый сотрудник (аккаунт): личный ключ с именем и участком; возвращает ключ */
function actionUserCreate(ss, info, payload) {
  var name = String(payload.name || '').trim();
  var section = String(payload.section || '').trim();
  var role = normRole(payload.role);
  if (!name || !role) return { ok: false, error: 'bad_request' };
  var ksh = ensureKeys(ss);
  var k = newKey();
  ksh.appendRow([k, role, name, true, section]);
  appendAudit(ss, [auditRow(Date.now(), info, 'admin', null, '_keys', k, 'create_user:' + role)]);
  return { ok: true, key: k, role: role, name: name, section: section };
}

/* Последнее ли это активное устройство с ролью admin (кроме указанного)? */
function isLastAdminDevice(ss, exceptId) {
  var dsh = ss.getSheetByName(DEVICES_SHEET);
  if (!dsh) return false;
  var dv = dsh.getDataRange().getValues();
  for (var i = 1; i < dv.length; i++) {
    if (!dv[i][0]) continue;
    if (String(dv[i][0]) === String(exceptId)) continue;
    if (String(dv[i][4] || '') === 'admin' && !isTrueCell(dv[i][10])) return false;
  }
  return true;
}

/* Смена роли устройства: создаём персональный ключ с нужной ролью и отдаём его устройству */
function actionUserSetRole(ss, info, payload) {
  var deviceId = String(payload.deviceId || '');
  var target = normRole(payload.role);
  if (!deviceId || !target) return { ok: false, error: 'bad_request' };
  if (payload.clientId && String(payload.clientId) === deviceId) return { ok: false, error: 'self_action' };
  var dsh = ensureDevices(ss);
  var dv = dsh.getDataRange().getValues();
  var idx = -1;
  for (var i = 1; i < dv.length; i++) {
    if (String(dv[i][0]) === deviceId) { idx = i; break; }
  }
  if (idx === -1) return { ok: false, error: 'device_not_found' };
  var row = dv[idx].slice(0);
  while (row.length < DEVICE_HEADER.length) row.push('');
  if (String(row[4] || '') === 'admin' && target !== 'admin' && isLastAdminDevice(ss, deviceId)) {
    return { ok: false, error: 'last_admin' };
  }
  var ksh = ensureKeys(ss);
  var k = newKey();
  var oldInfo = getKeyInfo(ss, String(row[3] || ''));
  var sec = oldInfo ? (oldInfo.section || '') : '';
  var who = String(row[1] || '').trim() || 'Пользователь';
  ksh.appendRow([k, target, who, true, sec]);
  row[4] = target;
  row[11] = k;
  dsh.getRange(idx + 1, 1, 1, DEVICE_HEADER.length).setValues([row]);
  appendAudit(ss, [auditRow(Date.now(), info, 'admin', null, '_devices', deviceId, 'set_role:' + target)]);
  return { ok: true, role: target };
}

function actionUserSetBlocked(ss, info, payload) {
  var deviceId = String(payload.deviceId || '');
  if (!deviceId) return { ok: false, error: 'bad_request' };
  if (payload.clientId && String(payload.clientId) === deviceId) return { ok: false, error: 'self_action' };
  var dsh = ensureDevices(ss);
  var dv = dsh.getDataRange().getValues();
  var idx = -1;
  for (var i = 1; i < dv.length; i++) {
    if (String(dv[i][0]) === deviceId) { idx = i; break; }
  }
  if (idx === -1) return { ok: false, error: 'device_not_found' };
  if (payload.blocked && String(dv[idx][4] || '') === 'admin' && isLastAdminDevice(ss, deviceId)) {
    return { ok: false, error: 'last_admin' };
  }
  dsh.getRange(idx + 1, 11).setValue(!!payload.blocked);
  appendAudit(ss, [auditRow(Date.now(), info, 'admin', null, '_devices', deviceId, payload.blocked ? 'block' : 'unblock')]);
  return { ok: true, blocked: !!payload.blocked };
}

/* ================= Обработка запроса синхронизации ================= */

function handle(payload) {
  if (!payload || typeof payload !== 'object') return { ok: false, error: 'bad_request' };
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var metaCode = getSyncCode(ss);
  var keysSheet = ss.getSheetByName(KEYS_SHEET);
  if (!metaCode && !keysSheet) return { ok: false, error: 'not_configured' };
  var info = getKeyInfo(ss, String(payload.code || ''));
  if (!info) return { ok: false, error: 'bad_code' };
  var role = info.role;
  var rejected = [];

  var action = payload.action ? String(payload.action) : '';
  if (action) return handleAction(ss, info, role, payload);

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return { ok: false, error: 'busy' };
  try {
    var codeStr = String(payload.code || '');
    var auditRows = [];
    var dev = null;
    if (payload.client) {
      trackAccount(ss, codeStr, payload.client);
      var fresh = getKeyInfo(ss, codeStr);
      if (fresh) info = fresh;
    }
    if (payload.client && payload.client.id) {
      dev = trackDevice(ss, codeStr, info, payload.client);
      if (dev && isTrueCell(dev.row[10])) return { ok: false, error: 'device_blocked' };
    }
    var since = (payload.since === null || payload.since === undefined)
      ? null : (Number(payload.since) || 0);
    var changesIn = payload.changes || {};
    var out = {};
    var nowMs = Date.now();

    for (var s = 0; s < STORES.length; s++) {
      var name = STORES[s];
      var sheet = ensureSheet(ss, name);
      var schema = SCHEMA[name];
      var values = sheet.getDataRange().getValues();
      var uCol = schema.indexOf('updatedAt');
      var rowsById = {};
      for (var r = 1; r < values.length; r++) {
        var idv = values[r][0];
        if (idv === '' || idv === null || idv === undefined) continue;
        rowsById[String(idv)] = r;
      }

      var items = changesIn[name] || [];
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (!it || it.id === undefined || it.id === null) continue;
        var id = String(it.id);
        var idx = rowsById[id];
        var curU = idx !== undefined ? (Number(values[idx][uCol]) || 0) : 0;
        var newU = Number(it.updatedAt) || 0;
        if (idx === undefined || newU > curU) {
          var existing = idx !== undefined ? rowToObj(schema, values[idx]) : null;
          if (!canApply(role, name, existing, it)) {
            rejected.push({ store: name, id: id, reason: 'forbidden', row: existing });
            auditRows.push(auditRow(nowMs, info, role, dev, name, id, 'rejected'));
            continue;
          }
          var row = schemaToRow(schema, it, nowMs);
          var op = (idx === undefined) ? 'create' : (it.deleted ? 'delete' : 'update');
          if (idx === undefined) {
            sheet.getRange(values.length + 1, 1, 1, schema.length).setValues([row]);
            values.push(row);
            rowsById[id] = values.length - 1;
          } else {
            sheet.getRange(idx + 1, 1, 1, schema.length).setValues([row]);
            values[idx] = row;
          }
          auditRows.push(auditRow(nowMs, info, role, dev, name, id, op));
        } else if (idx !== undefined) {
          /* Пришла версия «старше» серверной. Если содержимое отличается — сообщаем
             устройству (reason: stale) с серверной строкой: клиент откатится и покажет
             предупреждение вместо молчаливой потери правки. Повтор того же — не ошибка. */
          var curObj = rowToObj(schema, values[idx]);
          var incObj = rowToObj(schema, schemaToRow(schema, it, curObj.srv || 0));
          if (contentKey(schema, curObj) !== contentKey(schema, incObj)) {
            rejected.push({ store: name, id: id, reason: 'stale', row: curObj });
            auditRows.push(auditRow(nowMs, info, role, dev, name, id, 'stale'));
          }
        }
      }

      var list = [];
      for (var r2 = 1; r2 < values.length; r2++) {
        var idv2 = values[r2][0];
        if (idv2 === '' || idv2 === null || idv2 === undefined) continue;
        var obj = rowToObj(schema, values[r2]);
        if (since === null || (Number(obj.srv) || 0) > since) list.push(obj);
      }
      out[name] = list;
    }

    appendAudit(ss, auditRows);

    var serverTime = Date.now();
    if (serverTime < nowMs) serverTime = nowMs;
    var resp = { ok: true, serverTime: serverTime, changes: out, rejected: rejected, role: role,
                 name: info.name, section: info.section || '' };
    /* отложенный ключ (смена роли администратором) — отдаём устройству и очищаем */
    if (dev) {
      var nk = String(dev.row[11] || '');
      if (nk && nk !== codeStr) {
        var nInfo = getKeyInfo(ss, nk);
        if (nInfo) {
          resp.newKey = nk;
          resp.newRole = nInfo.role;
          ensureDevices(ss).getRange(dev.index + 1, 12).setValue('');
        }
      }
    }
    return resp;
  } finally {
    lock.releaseLock();
  }
}

/* ================= Листы и преобразование строк ================= */

function ensureSheet(ss, name) {
  var sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  var header = SCHEMA[name];
  var first = sh.getRange(1, 1, 1, header.length).getValues()[0];
  var same = true;
  for (var i = 0; i < header.length; i++) {
    if (String(first[i]) !== header[i]) { same = false; break; }
  }
  if (!same) sh.getRange(1, 1, 1, header.length).setValues([header]);
  return sh;
}

/* Объект → строка листа (массивы и объекты — в JSON-строку) */
function schemaToRow(schema, it, nowMs) {
  var row = [];
  for (var c = 0; c < schema.length; c++) {
    var f = schema[c];
    if (f === 'srv') { row.push(nowMs); continue; }
    var v = it[f];
    if (v === undefined || v === null) { row.push(''); continue; }
    if (JSON_FIELDS[f] || typeof v === 'object') { row.push(JSON.stringify(v)); continue; }
    if (BOOL_FIELDS[f]) { row.push(v ? true : false); continue; }
    row.push(v);
  }
  return row;
}

/* Канонический вид значения (ключи объектов отсортированы) — чтобы сравнивать содержимое
   независимо от порядка ключей в JSON */
function canonVal(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Object.prototype.toString.call(v) === '[object Array]') {
    var a = [];
    for (var i = 0; i < v.length; i++) a.push(canonVal(v[i]));
    return a;
  }
  var keys = Object.keys(v).sort();
  var o = {};
  for (var k = 0; k < keys.length; k++) o[keys[k]] = canonVal(v[keys[k]]);
  return o;
}

/* Строка сравнения содержимого объекта без служебных полей srv и updatedAt */
function contentKey(schema, obj) {
  var copy = {};
  for (var c = 0; c < schema.length; c++) {
    var f = schema[c];
    if (f === 'srv' || f === 'updatedAt') continue;
    copy[f] = (obj[f] === undefined) ? null : obj[f];
  }
  return JSON.stringify(canonVal(copy));
}

/* Строка листа → объект (JSON-строки обратно в массивы, числа и флаги — в типы) */
function rowToObj(schema, row) {
  var obj = {};
  for (var c = 0; c < schema.length; c++) {
    var f = schema[c];
    var v = row[c];
    if (JSON_FIELDS[f]) {
      if (v === '' || v === null || v === undefined) { obj[f] = []; }
      else {
        try { obj[f] = JSON.parse(String(v)); } catch (e) { obj[f] = []; }
      }
      continue;
    }
    if (f === 'srv') { obj[f] = (v === '' || v === null || v === undefined) ? 0 : (Number(v) || 0); continue; }
    if (f === 'fixedAt') { obj[f] = (v === '' || v === null || v === undefined) ? null : (Number(v) || null); continue; }
    if (NUM_FIELDS[f]) { obj[f] = (v === '' || v === null || v === undefined) ? 0 : (Number(v) || 0); continue; }
    if (BOOL_FIELDS[f]) { obj[f] = (v === true || String(v).toLowerCase() === 'true'); continue; }
    if (v === null || v === undefined) { obj[f] = ''; continue; }
    obj[f] = v;
  }
  return obj;
}


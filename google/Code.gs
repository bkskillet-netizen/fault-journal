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

/* ---------- Ключи доступа по ролям (лист _keys: key | role | name | active) ----------
   Роль ключа определяет, что можно менять через API:
     admin    — всё (создавать, менять, удалять);
     executor — создавать записи; менять у существующих записей только «Что сделано»,
                статус, fixedAt, комментарии, историю; удалять нельзя;
     operator — только создавать заявки/записи (и новые участки/шкафы из формы);
                менять существующие записи, участки и шкафы нельзя.
   Ключ администратора продублирован на листе _meta (B2) — для совместимости. */
var KEYS_SHEET = '_keys';
var KEY_HEADER = ['key', 'role', 'name', 'active'];
var RECORD_FROZEN_FIELDS = ['id', 'createdAt', 'sectionId', 'sectionName', 'cabinetId', 'cabinetCode',
                            'location', 'type', 'severity', 'description', 'author', 'photos'];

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
  if (cb) {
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
    code = Utilities.getUuid().replace(/-/g, '').slice(0, 12);
    meta.getRange(2, 1).setValue('sync_code');
    meta.getRange(2, 2).setValue(code);
  } else {
    code = String(code);
  }
  setupKeys(ss, code);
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
  if (!adminPresent) sh.appendRow([adminCode, 'admin', 'Администратор', true]);
  if (!have.executor) sh.appendRow([newKey(), 'executor', 'Исполнитель', true]);
  if (!have.operator) sh.appendRow([newKey(), 'operator', 'Мастер цеха', true]);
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
    var nm = values[r][2] ? (' (' + values[r][2] + ')') : '';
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
      return { role: role, name: String(values[r][2] || '') };
    }
  }
  var metaCode = getSyncCode(ss);
  if (metaCode && String(metaCode) === code) {
    return { role: 'admin', name: 'Администратор' };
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

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return { ok: false, error: 'busy' };
  try {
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
            continue;
          }
          var row = schemaToRow(schema, it, nowMs);
          if (idx === undefined) {
            sheet.getRange(values.length + 1, 1, 1, schema.length).setValues([row]);
            values.push(row);
            rowsById[id] = values.length - 1;
          } else {
            sheet.getRange(idx + 1, 1, 1, schema.length).setValues([row]);
            values[idx] = row;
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

    var serverTime = Date.now();
    if (serverTime < nowMs) serverTime = nowMs;
    return { ok: true, serverTime: serverTime, changes: out, rejected: rejected, role: role, name: info.name };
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


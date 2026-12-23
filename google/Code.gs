/**
 * Оперативный журнал — синхронизация с Google Таблицей (Google Apps Script).
 *
 * Как подключить (подробно — в README, раздел «Синхронизация с Google Таблицей»):
 *   1. Создайте Google Таблицу (она будет общей базой журнала).
 *   2. Расширения → Apps Script → вставьте этот файл (Code.gs).
 *   3. В редакторе скрипта выберите функцию setup и нажмите «Выполнить» (один раз).
 *      Она создаст листы sections / cabinets / records / _meta / _keys / _devices
 *      и ключ администратора (лист _meta, B2). Сотрудники добавляются в приложении:
 *      вкладка «Люди» → «Новый сотрудник» (роли: Начальник цеха / Мастер участка / Исполнитель).
 *      Логин и пароль администратора задаются в приложении (карточка аккаунта) или
 *      функцией setAdminCredentials(). Порядок в таблице наводит функция tidy().
 *   4. Развернуть → Новое развёртывание → тип «Веб-приложение»:
 *        «Запуск от имени» — я (владелец таблицы),
 *        «Доступ» — все (Anyone).
 *      Скопируйте URL вида https://script.google.com/macros/s/…/exec.
 *   5. В приложении: экран «Подключение к журналу» → «Администратор» → логин и пароль
 *      (или админ-ключ из _meta!B2, пока логин/пароль не заданы).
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
  ensureKeys(ss);
  ensureDevices(ss);
  SpreadsheetApp.flush();
  Logger.log('Готово. Ключ администратора — лист _meta, B2. Сотрудники добавляются в приложении.');
  try {
    SpreadsheetApp.getUi().alert(
      'Готово!\n\nЛисты созданы. Ключ администратора — на листе _meta (ячейка B2) и в Журнале выполнения.'
      + '\n\nДальше:'
      + '\n1) Развернуть → Новое развёртывание → Веб-приложение (запуск: от имени меня; доступ: все).'
      + '\n2) В приложении: «Подключение к журналу» → вкладка «Администратор» → логин и пароль'
      + ' (задаются в приложении или функцией setAdminCredentials). Пока логин/пароль не заданы —'
      + ' вкладка «Сотрудник» и админ-ключ из _meta!B2.'
      + '\n3) Сотрудники: вкладка «Люди» → «Новый сотрудник» → выбор роли → QR.'
      + '\n4) Если в таблице накопились лишние ключи/устройства — выполните функцию tidy().'
    );
  } catch (e) {
    Logger.log('Окно сообщения недоступно (' + e + ') — смотрите Журнал выполнения.');
  }
  return code;
}

/* Логин и пароль администратора (вход с любого устройства). Запуск из редактора Apps Script. */
function setAdminCredentials() {
  var ss = getBoundSpreadsheet();
  var ui = SpreadsheetApp.getUi();
  var r1 = ui.prompt('Логин администратора', 'Введите логин (латиница/цифры/._-, 2–32 символа):', ui.ButtonSet.OK_CANCEL);
  if (r1.getSelectedButton() !== ui.Button.OK) return null;
  var login = String(r1.getResponseText() || '').trim();
  var r2 = ui.prompt('Пароль администратора', 'Введите пароль (не короче 6 символов):', ui.ButtonSet.OK_CANCEL);
  if (r2.getSelectedButton() !== ui.Button.OK) return null;
  var password = String(r2.getResponseText() || '');
  if (!/^[A-Za-z0-9_.-]{2,32}$/.test(login)) { ui.alert('Логин: латиница/цифры/._-, 2–32 символа'); return null; }
  if (password.length < 6) { ui.alert('Пароль — не короче 6 символов'); return null; }
  var salt = newKey();
  metaSet(ss, META_ADMIN_LOGIN, login);
  metaSet(ss, META_ADMIN_SALT, salt);
  metaSet(ss, META_ADMIN_HASH, adminPassHash(salt, password));
  Logger.log('Логин администратора сохранён: ' + login);
  ui.alert('Готово: логин администратора «' + login + '» сохранён.\nВ приложении: «Подключение к журналу» → «Администратор» → логин и пароль.');
  return login;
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

/* Роли сотрудников: chief (Начальник цеха) > master (Мастер участка) > executor (Исполнитель).
   admin — только владелец (вход по логину и паролю, в _keys не хранится).
   Старый код operator считается master. */
function normRole(role) {
  var r = String(role == null ? '' : role).trim().toLowerCase();
  if (r === 'admin' || r === 'админ' || r === 'администратор') return 'admin';
  if (r === 'chief' || r === 'начальник цеха' || r === 'начальник') return 'chief';
  if (r === 'master' || r === 'мастер участка' || r === 'мастер' || r === 'operator' || r === 'мастер цеха') return 'master';
  if (r === 'executor' || r === 'исполнитель') return 'executor';
  return '';
}

function isStaffRole(role) { return role === 'chief' || role === 'master' || role === 'executor'; }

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
  return lines.length ? lines.join('\n') : '(ключей нет — добавьте сотрудников в приложении: «Люди → Новый сотрудник»)';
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

/* Что роли можно менять (проверка на сервере):
   - admin: всё (в т.ч. удаление записей, шкафов, участков);
   - chief (Начальник цеха): новые заявки; правка любых полей и статусов существующих
     записей; создание и правка участков/шкафов; удалять ничего нельзя;
   - master (Мастер участка): только новое (заявки, новые участки/шкафы из формы);
   - executor (Исполнитель): новые записи; у существующих записей — только «Что сделано»,
     статус, fixedAt, комментарии, история; удалять нельзя. */
function canApply(role, store, existing, item) {
  var isDelete = !!item.deleted;
  if (role === 'admin') return true;
  if (store === 'records') {
    if (isDelete) return false;
    if (!existing) return true;
    if (existing.deleted) return false;
    if (role === 'chief') return true;
    if (role === 'executor') {
      for (var i = 0; i < RECORD_FROZEN_FIELDS.length; i++) {
        var f = RECORD_FROZEN_FIELDS[i];
        if (String(normVal(item[f])) !== String(normVal(existing[f]))) return false;
      }
      return true;
    }
    return false;
  }
  if (store === 'sections' || store === 'cabinets') {
    if (isDelete) return false;
    if (!existing) return true;
    return role === 'chief';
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

/* Обновляет строку устройства по данным синхронизации; возвращает {index, row}.
   Администратор в _devices не ведётся: он один, входит с любого устройства по логину/паролю. */
function trackDevice(ss, code, info, client) {
  if (!client || !client.id) return null;
  if (info && info.role === 'admin') return null;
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
  if (String(getSyncCode(ss)) === String(code)) return; /* ключ администратора — не аккаунт в _keys */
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

/* ================= Учётные данные администратора (лист _meta) =================
   admin_login / admin_pass_salt / admin_pass_hash. Пароль хранится только как SHA-256(соль:пароль).
   Задать/сменить: в приложении (карточка аккаунта → «Логин и пароль администратора»)
   или функцией setAdminCredentials() из редактора Apps Script. */

var META_ADMIN_LOGIN = 'admin_login';
var META_ADMIN_SALT = 'admin_pass_salt';
var META_ADMIN_HASH = 'admin_pass_hash';

function metaGet(ss, key) {
  var sh = ss.getSheetByName('_meta');
  if (!sh) return '';
  var values = sh.getDataRange().getValues();
  for (var r = 0; r < values.length; r++) {
    if (String(values[r][0]) === key) return String(values[r][1] == null ? '' : values[r][1]);
  }
  return '';
}

function metaSet(ss, key, value) {
  var sh = ensureMeta(ss);
  var values = sh.getDataRange().getValues();
  for (var r = 0; r < values.length; r++) {
    if (String(values[r][0]) === key) {
      sh.getRange(r + 1, 2).setValue(value);
      return;
    }
  }
  sh.appendRow([key, value]);
}

function sha256Hex(text) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(text), Utilities.Charset.UTF_8);
  var out = '';
  for (var i = 0; i < bytes.length; i++) {
    var b = bytes[i];
    if (b < 0) b += 256;
    var h = b.toString(16);
    out += (h.length < 2 ? '0' : '') + h;
  }
  return out;
}

function adminPassHash(salt, password) { return sha256Hex(String(salt) + ':' + String(password)); }

/* Вход администратора: логин + пароль → админ-ключ (из _meta!B2). Ключ в ответе не светится
   в списках; знает его только приложение администратора. */
function actionAdminLogin(ss, payload) {
  var login = String(payload.login || '').trim().toLowerCase();
  var password = String(payload.password || '');
  var metaLogin = metaGet(ss, META_ADMIN_LOGIN).trim().toLowerCase();
  var salt = metaGet(ss, META_ADMIN_SALT);
  var hash = metaGet(ss, META_ADMIN_HASH);
  if (!metaLogin || !hash) return { ok: false, error: 'no_admin_login' };
  if (login !== metaLogin || adminPassHash(salt, password) !== hash) return { ok: false, error: 'bad_login' };
  var code = getSyncCode(ss);
  if (!code) return { ok: false, error: 'not_configured' };
  return { ok: true, key: String(code), role: 'admin', name: 'Администратор' };
}

function actionAdminSetCredentials(ss, info, payload) {
  var login = String(payload.login || '').trim();
  var password = String(payload.password || '');
  if (!/^[A-Za-z0-9_.-]{2,32}$/.test(login)) return { ok: false, error: 'bad_login_format' };
  if (password.length < 6) return { ok: false, error: 'weak_password' };
  var salt = newKey();
  metaSet(ss, META_ADMIN_LOGIN, login);
  metaSet(ss, META_ADMIN_SALT, salt);
  metaSet(ss, META_ADMIN_HASH, adminPassHash(salt, password));
  appendAudit(ss, [auditRow(Date.now(), info, 'admin', null, '_meta', login, 'set_admin_credentials')]);
  return { ok: true, login: login };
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
    if (action === 'user_delete') return actionUserDelete(ss, info, payload);
    if (action === 'key_delete') return actionKeyDelete(ss, info, payload);
    if (action === 'admin_set_credentials') return actionAdminSetCredentials(ss, info, payload);
    return { ok: false, error: 'bad_request' };
  } finally {
    lock.releaseLock();
  }
}

/* Список для вкладки «Люди»: только сотрудники (администратор не показывается и не ведётся).
   У ключей есть inUse — используется ли ключ каким-либо устройством. */
function actionUsersList(ss) {
  var adminCode = String(getSyncCode(ss));
  var users = [];
  var usedKeys = {};
  var dsh = ss.getSheetByName(DEVICES_SHEET);
  if (dsh) {
    var dv = dsh.getDataRange().getValues();
    for (var i = 1; i < dv.length; i++) {
      if (!dv[i][0]) continue;
      var dRole = normRole(dv[i][4]) || String(dv[i][4] || '');
      if (dRole === 'admin') continue;
      var dKey = String(dv[i][3] || '');
      if (dKey) usedKeys[dKey] = true;
      users.push({
        deviceId: String(dv[i][0]),
        name: String(dv[i][1] || ''),
        section: String(dv[i][2] || ''),
        role: dRole,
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
      var kKey = String(kv[r][0]);
      var kRole = normRole(kv[r][1]) || String(kv[r][1] || '');
      if (kRole === 'admin' || kKey === adminCode) continue;
      keys.push({
        key: kKey,
        role: kRole,
        name: String(kv[r][2] || ''),
        active: isActiveCell(kv[r][3]),
        section: String(kv[r][4] || ''),
        inUse: !!usedKeys[kKey]
      });
    }
  }
  return { ok: true, users: users, keys: keys, serverTime: Date.now() };
}

/* Новый сотрудник (аккаунт): личный ключ с именем и участком.
   Роли — только сотрудники: chief (Начальник цеха), master (Мастер участка), executor (Исполнитель). */
function actionUserCreate(ss, info, payload) {
  var name = String(payload.name || '').trim();
  var section = String(payload.section || '').trim();
  var role = normRole(payload.role);
  /* имя и участок можно не указывать — сотрудник заполнит их сам при первом входе */
  if (!isStaffRole(role)) return { ok: false, error: 'bad_request' };
  var ksh = ensureKeys(ss);
  var k = newKey();
  ksh.appendRow([k, role, name, true, section]);
  appendAudit(ss, [auditRow(Date.now(), info, 'admin', null, '_keys', k, 'create_user:' + role)]);
  return { ok: true, key: k, role: role, name: name, section: section };
}

/* Смена роли сотрудника. Если ключ устройства личный (одно устройство) — роль меняется
   в его строке _keys (новый ключ не создаётся; устройство получит новую роль при следующей
   синхронизации). Если ключ общий (несколько устройств) — выдаётся новый персональный
   ключ (newKey), как раньше. Роль admin назначить нельзя — администратор один. */
function actionUserSetRole(ss, info, payload) {
  var deviceId = String(payload.deviceId || '');
  var target = normRole(payload.role);
  if (!deviceId || !isStaffRole(target)) return { ok: false, error: 'bad_request' };
  var dsh = ensureDevices(ss);
  var dv = dsh.getDataRange().getValues();
  var idx = -1;
  for (var i = 1; i < dv.length; i++) {
    if (String(dv[i][0]) === deviceId) { idx = i; break; }
  }
  if (idx === -1) return { ok: false, error: 'device_not_found' };
  var row = dv[idx].slice(0);
  while (row.length < DEVICE_HEADER.length) row.push('');
  var oldKey = String(row[3] || '');
  var usedBy = 0;
  for (var j = 1; j < dv.length; j++) {
    if (oldKey && String(dv[j][3] || '') === oldKey) usedBy++;
  }
  row[11] = '';
  var mode = 'inplace';
  if (usedBy > 1 || !oldKey) {
    /* общий ключ — выдаём устройству новый персональный */
    var ksh = ensureKeys(ss);
    var k = newKey();
    var oldInfo = getKeyInfo(ss, oldKey);
    var sec = oldInfo ? (oldInfo.section || '') : '';
    var who = String(row[1] || '').trim() || 'Пользователь';
    ksh.appendRow([k, target, who, true, sec]);
    row[11] = k;
    mode = 'newKey';
  } else {
    /* личный ключ — меняем роль в его строке */
    var ksh2 = ss.getSheetByName(KEYS_SHEET);
    if (ksh2) {
      var kv = ksh2.getDataRange().getValues();
      for (var r = 1; r < kv.length; r++) {
        if (String(kv[r][0]) !== oldKey) continue;
        ksh2.getRange(r + 1, 2).setValue(target);
        break;
      }
    }
  }
  row[4] = target;
  dsh.getRange(idx + 1, 1, 1, DEVICE_HEADER.length).setValues([row]);
  appendAudit(ss, [auditRow(Date.now(), info, 'admin', null, '_devices', deviceId, 'set_role:' + target)]);
  return { ok: true, role: target, mode: mode };
}

function actionUserSetBlocked(ss, info, payload) {
  var deviceId = String(payload.deviceId || '');
  if (!deviceId) return { ok: false, error: 'bad_request' };
  var dsh = ensureDevices(ss);
  var dv = dsh.getDataRange().getValues();
  var idx = -1;
  for (var i = 1; i < dv.length; i++) {
    if (String(dv[i][0]) === deviceId) { idx = i; break; }
  }
  if (idx === -1) return { ok: false, error: 'device_not_found' };
  dsh.getRange(idx + 1, 11).setValue(!!payload.blocked);
  appendAudit(ss, [auditRow(Date.now(), info, 'admin', null, '_devices', deviceId, payload.blocked ? 'block' : 'unblock')]);
  return { ok: true, blocked: !!payload.blocked };
}

/* Удалить строку ключа из _keys (кроме ключа администратора); true — если удалил */
function deleteKeyRow(ss, key) {
  if (!key) return false;
  if (String(getSyncCode(ss)) === String(key)) return false;
  var sh = ss.getSheetByName(KEYS_SHEET);
  if (!sh) return false;
  var values = sh.getDataRange().getValues();
  for (var r = 1; r < values.length; r++) {
    if (String(values[r][0]) !== String(key)) continue;
    sh.deleteRow(r + 1);
    return true;
  }
  return false;
}

/* Удалить устройство из _devices; если его ключ больше нигде не используется — и из _keys */
function actionUserDelete(ss, info, payload) {
  var deviceId = String(payload.deviceId || '');
  if (!deviceId) return { ok: false, error: 'bad_request' };
  var dsh = ensureDevices(ss);
  var dv = dsh.getDataRange().getValues();
  var idx = -1;
  for (var i = 1; i < dv.length; i++) {
    if (String(dv[i][0]) === deviceId) { idx = i; break; }
  }
  if (idx === -1) return { ok: false, error: 'device_not_found' };
  var key = String(dv[idx][3] || '');
  dsh.deleteRow(idx + 1);
  var dv2 = dsh.getDataRange().getValues();
  var stillUsed = false;
  for (var j = 1; j < dv2.length; j++) {
    if (key && String(dv2[j][3] || '') === key) { stillUsed = true; break; }
  }
  var removedKey = false;
  if (key && !stillUsed) removedKey = deleteKeyRow(ss, key);
  appendAudit(ss, [auditRow(Date.now(), info, 'admin', null, '_devices', deviceId, 'delete_device')]);
  return { ok: true, removedKey: removedKey };
}

/* Удалить ключ сотрудника (только если им не пользуется ни одно устройство) */
function actionKeyDelete(ss, info, payload) {
  var key = String(payload.key || '');
  if (!key) return { ok: false, error: 'bad_request' };
  if (String(getSyncCode(ss)) === key) return { ok: false, error: 'bad_request' };
  var dsh = ss.getSheetByName(DEVICES_SHEET);
  if (dsh) {
    var dv = dsh.getDataRange().getValues();
    for (var i = 1; i < dv.length; i++) {
      if (String(dv[i][3] || '') === key) return { ok: false, error: 'key_in_use' };
    }
  }
  if (!deleteKeyRow(ss, key)) return { ok: false, error: 'key_not_found' };
  appendAudit(ss, [auditRow(Date.now(), info, 'admin', null, '_keys', key, 'delete_key')]);
  return { ok: true };
}

/* ================= Обработка запроса синхронизации ================= */

function handle(payload) {
  if (!payload || typeof payload !== 'object') return { ok: false, error: 'bad_request' };
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  /* вход администратора по логину и паролю — до проверки ключа (ключ выдаёт сам сервер) */
  if (String(payload.action || '') === 'admin_login') {
    var loginLock = LockService.getScriptLock();
    if (!loginLock.tryLock(20000)) return { ok: false, error: 'busy' };
    try { return actionAdminLogin(ss, payload); } finally { loginLock.releaseLock(); }
  }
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

/* ================= Навести порядок в таблице (запуск из редактора: tidy) =================
   - _keys: убрать строку администратора, неактивные ключи без устройств, пустые строки;
     перевести старые роли (operator → master); отсортировать по роли и имени;
   - _devices: убрать устройства администратора, устройства с недействительным/отключённым
     ключом, отключённые устройства без активности более 30 дней; перевести роли; отсортировать.
   Возвращает текстовый отчёт (он же в Журнале выполнения). */
function tidy() {
  var ss = getBoundSpreadsheet();
  var adminCode = String(getSyncCode(ss));
  var now = Date.now();
  var OLD_MS = 30 * 24 * 3600 * 1000;
  var ROLE_ORDER = { chief: 0, master: 1, executor: 2 };
  var report = [];

  /* --- ключи --- */
  var ksh = ensureKeys(ss);
  var kv = ksh.getDataRange().getValues();
  var keys = [], removedAdminKeys = 0, removedEmpty = 0, convertedRoles = 0;
  for (var r = 1; r < kv.length; r++) {
    var k = kv[r][0];
    if (k === '' || k === null || k === undefined) { removedEmpty++; continue; }
    var role = normRole(kv[r][1]);
    var rawRole = String(kv[r][1] || '').trim();
    if (role === 'admin' || String(k) === adminCode) { removedAdminKeys++; continue; }
    if (!role) { report.push('Ключ ' + k + ': неизвестная роль "' + rawRole + '" — не тронут'); continue; }
    if (rawRole && rawRole.toLowerCase() !== role) convertedRoles++;
    keys.push({
      key: String(k),
      role: role,
      name: String(kv[r][2] || '').trim(),
      active: isActiveCell(kv[r][3]),
      section: String(kv[r][4] || '').trim()
    });
  }

  /* --- устройства --- */
  var dsh = ensureDevices(ss);
  var dv = dsh.getDataRange().getValues();
  var activeKeys = {};
  for (var a = 0; a < keys.length; a++) if (keys[a].active) activeKeys[keys[a].key] = true;
  var devices = [], removedAdminDev = 0, removedOrphan = 0, removedOld = 0, devRoles = 0;
  for (var d = 1; d < dv.length; d++) {
    if (!dv[d][0]) continue;
    var dRoleRaw = String(dv[d][4] || '').trim();
    var dRole = normRole(dRoleRaw);
    if (dRole === 'admin') { removedAdminDev++; continue; }
    var dKey = String(dv[d][3] || '');
    if (!dKey || !activeKeys[dKey]) { removedOrphan++; continue; }
    var dBlocked = isTrueCell(dv[d][10]);
    var dLast = Number(dv[d][9]) || 0;
    if (dBlocked && dLast && (now - dLast) > OLD_MS) { removedOld++; continue; }
    if (dRoleRaw.toLowerCase() !== dRole) devRoles++;
    var drow = dv[d].slice(0);
    while (drow.length < DEVICE_HEADER.length) drow.push('');
    drow[4] = dRole || 'master';
    devices.push(drow);
  }

  /* ключи, неактивные и не используемые ни одним устройством, — удаляем */
  var usedKeys = {};
  for (var u = 0; u < devices.length; u++) usedKeys[String(devices[u][3])] = true;
  var keptKeys = [], removedInactive = 0, unusedActive = 0;
  for (var t = 0; t < keys.length; t++) {
    if (!keys[t].active && !usedKeys[keys[t].key]) { removedInactive++; continue; }
    if (keys[t].active && !usedKeys[keys[t].key]) unusedActive++;
    keptKeys.push(keys[t]);
  }
  keptKeys.sort(function (x, y) {
    var rx = (ROLE_ORDER[x.role] != null) ? ROLE_ORDER[x.role] : 9;
    var ry = (ROLE_ORDER[y.role] != null) ? ROLE_ORDER[y.role] : 9;
    if (rx !== ry) return rx - ry;
    return String(x.name || '').localeCompare(String(y.name || ''), 'ru');
  });
  devices.sort(function (x, y) {
    return String(x[1] || '').localeCompare(String(y[1] || ''), 'ru');
  });

  /* --- запись --- */
  var krows = [KEY_HEADER];
  for (var kk = 0; kk < keptKeys.length; kk++) {
    var k1 = keptKeys[kk];
    krows.push([k1.key, k1.role, k1.name, k1.active ? true : false, k1.section]);
  }
  ksh.clear();
  ksh.getRange(1, 1, krows.length, KEY_HEADER.length).setValues(krows);

  var drows = [DEVICE_HEADER];
  for (var dd = 0; dd < devices.length; dd++) drows.push(devices[dd]);
  dsh.clear();
  dsh.getRange(1, 1, drows.length, DEVICE_HEADER.length).setValues(drows);

  report.unshift(
    'Порядок наведён:',
    '- _keys: ' + keptKeys.length + ' ключ(ей); удалено: админ-строк ' + removedAdminKeys
      + ', неактивных без устройств ' + removedInactive + ', пустых строк ' + removedEmpty
      + '; старых ролей переведено ' + convertedRoles,
    '- _devices: ' + devices.length + ' устройств(о); удалено: админ-устройств ' + removedAdminDev
      + ', с недействительным ключом ' + removedOrphan + ', отключённых > 30 дней ' + removedOld
      + '; ролей переведено ' + devRoles,
    '- активных ключей без устройств: ' + unusedActive
      + ' (можно удалить в приложении: «Люди → Коды входа»)'
  );
  var text = report.join('\n');
  Logger.log(text);
  try { SpreadsheetApp.getUi().alert(text); } catch (e) { /* окно недоступно — смотрите Журнал */ }
  return text;
}


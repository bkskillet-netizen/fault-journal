"""shot_server.py — dev-сервер для скриншотов.

Отдаёт файлы проекта и страницу-обёртку /__shot__.html?hash=<маршрут>, которая
показывает приложение в iframe и блокирует событие load на 3 c (скрипт /__slow__.js),
чтобы Firefox --screenshot успел снять уже отрисованный экран.
"""
import http.server
import json
import os
import re
import socketserver
import sys
import threading
import time
import urllib.parse
import uuid

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

# ---------- Мок синхронизации (тот же протокол, что у google/Code.gs) ----------
MOCK_SYNC_CODE = 'test-code'
MOCK_STORES = ('sections', 'cabinets', 'records')
# Ключи (как лист _keys в Code.gs): ключ -> роль/имя/участок.
# test-code — ключ администратора (в Code.gs он в _meta, в _keys не хранится).
MOCK_KEYS = {
    'test-code': {'role': 'admin', 'name': 'Администратор', 'section': ''},
    'test-chief': {'role': 'chief', 'name': 'Начальник цеха', 'section': ''},
    'test-master': {'role': 'master', 'name': 'Мастер участка', 'section': ''},
    'test-executor': {'role': 'executor', 'name': 'Исполнитель', 'section': ''},
}
# Логин/пароль администратора (как _meta: admin_login / admin_pass_hash в Code.gs)
MOCK_ADMIN = {'login': 'admin', 'password': 'secret1'}
MOCK_STAFF_ROLES = ('chief', 'master', 'executor')
# Поля записи, которые исполнитель менять не может (как RECORD_FROZEN_FIELDS в Code.gs)
MOCK_RECORD_FROZEN = ['id', 'createdAt', 'sectionId', 'sectionName', 'cabinetId', 'cabinetCode',
                      'location', 'type', 'severity', 'description', 'author', 'photos']
_mock_lock = threading.Lock()
_mock_state = {'srv': 0, 'stores': {s: {} for s in MOCK_STORES},
               'keys': {k: dict(v) for k, v in MOCK_KEYS.items()}, 'devices': {}, 'audit': [],
               'admin': dict(MOCK_ADMIN)}

JSONP_CB_RE = re.compile(r'^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$')


def _audit(at, info, role, device_id, device_name, store, oid, op):
    """Строка аудита (как auditRow в Code.gs)."""
    return {'at': at, 'keyName': (info or {}).get('name', ''), 'role': role,
            'deviceId': device_id, 'deviceName': device_name,
            'store': store, 'id': oid, 'op': op}


def _mock_now():
    now = int(time.time() * 1000)
    _mock_state['srv'] = max(now, _mock_state['srv'] + 1)
    return _mock_state['srv']


def _mock_reset():
    with _mock_lock:
        _mock_state['srv'] = 0
        _mock_state['stores'] = {s: {} for s in MOCK_STORES}
        _mock_state['keys'] = {k: dict(v) for k, v in MOCK_KEYS.items()}
        _mock_state['devices'] = {}
        _mock_state['audit'] = []
        _mock_state['admin'] = dict(MOCK_ADMIN)


def _mock_admin_login(payload):
    """Вход администратора: логин + пароль → админ-ключ (как actionAdminLogin в Code.gs)."""
    with _mock_lock:
        adm = _mock_state['admin']
    login = str(payload.get('login') or '').strip().lower()
    password = str(payload.get('password') or '')
    if not adm.get('login'):
        return {'ok': False, 'error': 'no_admin_login'}
    if login != str(adm.get('login', '')).lower() or password != str(adm.get('password', '')):
        return {'ok': False, 'error': 'bad_login'}
    return {'ok': True, 'key': MOCK_SYNC_CODE, 'role': 'admin', 'name': 'Администратор'}


def _mock_action(action, info, payload):
    """Действия администратора (users_list / user_create / user_set_role / user_set_blocked /
    user_delete / key_delete / admin_set_credentials)."""
    with _mock_lock:
        st = _mock_state
        if action == 'users_list':
            admin_code = MOCK_SYNC_CODE
            users = []
            used_keys = set()
            for row in st['devices'].values():
                r_role = row.get('role', '')
                if r_role == 'admin':
                    continue
                if row.get('key'):
                    used_keys.add(row['key'])
                users.append({
                    'deviceId': row['deviceId'], 'name': row.get('name', ''),
                    'section': row.get('section', ''), 'role': r_role,
                    'keyName': row.get('keyName', ''), 'platform': row.get('platform', ''),
                    'appVersion': row.get('appVersion', ''), 'firstSeen': row.get('firstSeen', 0),
                    'lastSeen': row.get('lastSeen', 0), 'blocked': bool(row.get('blocked')),
                    'pendingRole': bool(row.get('newKey')),
                })
            keys = [{'key': k, 'role': inf.get('role', ''), 'name': inf.get('name', ''),
                     'active': True, 'section': inf.get('section', ''), 'inUse': k in used_keys}
                    for k, inf in st['keys'].items()
                    if inf.get('role') != 'admin' and k != admin_code]
            keys.sort(key=lambda x: x['key'])
            return {'ok': True, 'users': users, 'keys': keys, 'serverTime': int(time.time() * 1000)}

        if action == 'user_create':
            name = str(payload.get('name') or '').strip()
            section = str(payload.get('section') or '').strip()
            role = str(payload.get('role') or '')
            # имя и участок можно не указывать — сотрудник заполнит сам при первом входе
            if role not in MOCK_STAFF_ROLES:
                return {'ok': False, 'error': 'bad_request'}
            k = uuid.uuid4().hex[:16]
            st['keys'][k] = {'role': role, 'name': name, 'section': section}
            st['audit'].append(_audit(int(time.time() * 1000), info, 'admin', '', '', '_keys', k, 'create_user:' + role))
            return {'ok': True, 'key': k, 'role': role, 'name': name, 'section': section}

        if action == 'user_set_role':
            did = str(payload.get('deviceId') or '')
            role = str(payload.get('role') or '')
            if role not in MOCK_STAFF_ROLES:
                return {'ok': False, 'error': 'bad_request'}
            row = st['devices'].get(did)
            if not row:
                return {'ok': False, 'error': 'device_not_found'}
            old_key = str(row.get('key') or '')
            used_by = sum(1 for d in st['devices'].values() if d.get('key') == old_key) if old_key else 0
            row['newKey'] = ''
            if used_by > 1 or not old_key:
                # общий ключ — выдаём устройству новый персональный (newKey)
                nk = uuid.uuid4().hex[:16]
                who = (row.get('name') or '').strip() or 'Пользователь'
                old = st['keys'].get(old_key) or {}
                st['keys'][nk] = {'role': role, 'name': who, 'section': old.get('section', '')}
                row['newKey'] = nk
                mode = 'newKey'
            else:
                # личный ключ — меняем роль в его строке (новый ключ не создаётся)
                if old_key in st['keys']:
                    st['keys'][old_key]['role'] = role
                mode = 'inplace'
            row['role'] = role
            st['audit'].append(_audit(int(time.time() * 1000), info, 'admin', '', '', '_devices', did, 'set_role:' + role))
            return {'ok': True, 'role': role, 'mode': mode}
        if action == 'user_set_blocked':
            did = str(payload.get('deviceId') or '')
            row = st['devices'].get(did)
            if not row:
                return {'ok': False, 'error': 'device_not_found'}
            row['blocked'] = bool(payload.get('blocked'))
            st['audit'].append(_audit(int(time.time() * 1000), info, 'admin', '', '', '_devices', did,
                                      'block' if row['blocked'] else 'unblock'))
            return {'ok': True, 'blocked': row['blocked']}
        if action == 'user_delete':
            did = str(payload.get('deviceId') or '')
            row = st['devices'].get(did)
            if not row:
                return {'ok': False, 'error': 'device_not_found'}
            key = str(row.get('key') or '')
            del st['devices'][did]
            still_used = any(d.get('key') == key for d in st['devices'].values()) if key else True
            removed_key = False
            if key and not still_used and key != MOCK_SYNC_CODE and key in st['keys']:
                del st['keys'][key]
                removed_key = True
            st['audit'].append(_audit(int(time.time() * 1000), info, 'admin', '', '', '_devices', did, 'delete_device'))
            return {'ok': True, 'removedKey': removed_key}
        if action == 'key_delete':
            key = str(payload.get('key') or '')
            if not key or key == MOCK_SYNC_CODE:
                return {'ok': False, 'error': 'bad_request'}
            if any(d.get('key') == key for d in st['devices'].values()):
                return {'ok': False, 'error': 'key_in_use'}
            if key not in st['keys']:
                return {'ok': False, 'error': 'key_not_found'}
            del st['keys'][key]
            st['audit'].append(_audit(int(time.time() * 1000), info, 'admin', '', '', '_keys', key, 'delete_key'))
            return {'ok': True}
        if action == 'admin_set_credentials':
            login = str(payload.get('login') or '').strip()
            password = str(payload.get('password') or '')
            if not re.match(r'^[A-Za-z0-9_.-]{2,32}$', login):
                return {'ok': False, 'error': 'bad_login_format'}
            if len(password) < 6:
                return {'ok': False, 'error': 'weak_password'}
            st['admin'] = {'login': login, 'password': password}
            st['audit'].append(_audit(int(time.time() * 1000), info, 'admin', '', '', '_meta', login, 'set_admin_credentials'))
            return {'ok': True, 'login': login}
        return {'ok': False, 'error': 'bad_request'}


def _norm_val(v):
    if v is None:
        return ''
    if isinstance(v, (dict, list)):
        return json.dumps(v, sort_keys=True, ensure_ascii=False)
    return v


def _mock_can_apply(role, store, existing, item):
    """Права по роли ключа (зеркало canApply() из google/Code.gs).
    chief — правит любые записи и справочники, но не удаляет; master — только новое;
    executor — новые записи + «Что сделано»/статус/комментарии; удаление — только admin."""
    is_delete = bool(item.get('deleted'))
    if role == 'admin':
        return True
    if store == 'records':
        if is_delete:
            return False
        if existing is None:
            return True
        if existing.get('deleted'):
            return False
        if role == 'chief':
            return True
        if role == 'executor':
            for f in MOCK_RECORD_FROZEN:
                if _norm_val(item.get(f)) != _norm_val(existing.get(f)):
                    return False
            return True
        return False
    if store in ('sections', 'cabinets'):
        if is_delete:
            return False
        if existing is None:
            return True
        return role == 'chief'
    return False


def _mock_same_content(a, b):
    """Совпадает ли содержимое (без служебных srv/updatedAt) — как contentKey в Code.gs."""
    keys = set(a.keys()) | set(b.keys())
    for k in keys:
        if k in ('srv', 'updatedAt'):
            continue
        if _norm_val(a.get(k)) != _norm_val(b.get(k)):
            return False
    return True


def _mock_handle(payload):
    if not isinstance(payload, dict):
        return {'ok': False, 'error': 'bad_request'}
    if payload.get('action') == 'admin_login':
        return _mock_admin_login(payload)
    with _mock_lock:
        info = _mock_state['keys'].get(payload.get('code'))
    if not info:
        return {'ok': False, 'error': 'bad_code'}
    role = info['role']
    action = payload.get('action')
    if action:
        if role != 'admin':
            return {'ok': False, 'error': 'forbidden'}
        return _mock_action(action, info, payload)
    since = payload.get('since')
    changes_in = payload.get('changes') or {}
    rejected = []
    code = payload.get('code')
    with _mock_lock:
        st = _mock_state
        stores = st['stores']
        now_ms = int(time.time() * 1000)
        # аккаунт: имя/участок из профиля устройства -> строка ключа (как trackAccount в Code.gs)
        dev = None
        client = payload.get('client')
        if isinstance(client, dict):
            krec = st['keys'].get(code)
            if krec is not None and krec.get('role') != 'admin' and code != MOCK_SYNC_CODE:
                nm_k = str(client.get('name') or '').strip()
                sec_k = str(client.get('section') or '').strip()
                if nm_k:
                    krec['name'] = nm_k
                if sec_k:
                    krec['section'] = sec_k
                info = krec
        if isinstance(client, dict) and client.get('id') and role != 'admin':
            did = str(client.get('id'))
            now = int(time.time() * 1000)
            row = st['devices'].get(did)
            if row is None:
                row = {
                    'deviceId': did, 'name': str(client.get('name') or ''),
                    'section': str(client.get('section') or ''), 'key': code, 'role': role,
                    'keyName': info.get('name', ''), 'platform': str(client.get('platform') or ''),
                    'appVersion': str(client.get('appVersion') or ''),
                    'firstSeen': now, 'lastSeen': now, 'blocked': False, 'newKey': '',
                }
                st['devices'][did] = row
            else:
                nm = str(client.get('name') or '').strip()
                sec = str(client.get('section') or '').strip()
                if nm:
                    row['name'] = nm
                if sec:
                    row['section'] = sec
                row['key'] = code
                if not row.get('newKey'):
                    row['role'] = role
                row['keyName'] = info.get('name', '')
                if client.get('platform'):
                    row['platform'] = str(client.get('platform'))
                if client.get('appVersion'):
                    row['appVersion'] = str(client.get('appVersion'))
                row['lastSeen'] = now
            dev = row
            if row.get('blocked'):
                return {'ok': False, 'error': 'device_blocked'}
        for store in MOCK_STORES:
            items = changes_in.get(store) or []
            if not isinstance(items, list):
                continue
            for it in items:
                if not isinstance(it, dict) or it.get('id') is None:
                    continue
                cur = stores[store].get(it['id'])
                iu = it.get('updatedAt') or 0
                cu = (cur or {}).get('updatedAt') or 0
                if not cur or iu > cu:
                    if not _mock_can_apply(role, store, cur, it):
                        rejected.append({
                            'store': store, 'id': it['id'], 'reason': 'forbidden',
                            'row': dict(cur) if cur is not None else None,
                        })
                        st['audit'].append(_audit(now_ms, info, role, dev['deviceId'] if dev else '',
                                                  dev['name'] if dev else '', store, it['id'], 'rejected'))
                        continue
                    row = dict(it)
                    row['srv'] = _mock_now()
                    stores[store][it['id']] = row
                    op = 'create' if cur is None else ('delete' if it.get('deleted') else 'update')
                    st['audit'].append(_audit(now_ms, info, role, dev['deviceId'] if dev else '',
                                              dev['name'] if dev else '', store, it['id'], op))
                elif cur is not None and not _mock_same_content(it, cur):
                    # версия «старше» серверной и содержимое другое -> сообщаем устройству (stale)
                    rejected.append({'store': store, 'id': it['id'], 'reason': 'stale', 'row': dict(cur)})
                    st['audit'].append(_audit(now_ms, info, role, dev['deviceId'] if dev else '',
                                              dev['name'] if dev else '', store, it['id'], 'stale'))
        out = {}
        for store in MOCK_STORES:
            rows = []
            for row in stores[store].values():
                if since is None or (row.get('srv') or 0) > since:
                    rows.append(dict(row))
            out[store] = rows
        server_time = max(int(time.time() * 1000), st['srv'])
        resp = {'ok': True, 'serverTime': server_time, 'changes': out,
                'rejected': rejected, 'role': role, 'name': info['name'],
                'section': info.get('section', '')}
        if dev and dev.get('newKey') and dev['newKey'] != code:
            nk = dev['newKey']
            ninfo = st['keys'].get(nk)
            if ninfo:
                resp['newKey'] = nk
                resp['newRole'] = ninfo['role']
                dev['newKey'] = ''
        return resp


def _mock_dump():
    with _mock_lock:
        return {
            'ok': True,
            'stores': {s: list(_mock_state['stores'][s].values()) for s in MOCK_STORES},
            'devices': list(_mock_state['devices'].values()),
            'keys': dict(_mock_state['keys']),
            'audit': list(_mock_state['audit']),
        }


WRAPPER = """<!doctype html>
<html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:#fff}
iframe{display:block;width:390px;height:{ih}px;border:0}
</style></head>
<body>
<iframe id="fr" src="about:blank"></iframe>
<script>
(function () {
  var hash = "{hash}";
  var role = "{role}";
  var sync = "{sync}";
  if (role) { try { localStorage.setItem('fj_role', role); } catch (e) {} }
  if (sync) {
    try {
      localStorage.setItem('fj_sync_url', location.origin + '/__sync__');
      localStorage.setItem('fj_sync_code', 'test-code');
    } catch (e) {}
  }
  var ifr = document.getElementById('fr');
  function go(h) { ifr.src = 'index.html#/' + h; }
  if (hash === 'record' || hash === 'cabinet') {
    var store = hash === 'record' ? 'records' : 'cabinets';
    try {
      var rq = indexedDB.open('fault-journal');
      rq.onerror = function () { go('journal'); };
      rq.onsuccess = function () {
        try {
          var tx = rq.result.transaction(store, 'readonly');
          var g = tx.objectStore(store).getAll();
          g.onsuccess = function () {
            var arr = g.result || [];
            go(arr.length ? (hash + '/' + arr[0].id) : 'journal');
          };
          g.onerror = function () { go('journal'); };
        } catch (e) { go('journal'); }
      };
    } catch (e) { go('journal'); }
  } else {
    go(hash);
  }
})();
</script>
<script src="__slow__.js?ms=6000&r={token}"></script>
</body></html>"""


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def log_message(self, *args):
        pass

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == '/__shot__.html':
            qs = urllib.parse.parse_qs(parsed.query)
            h = qs.get('hash', ['journal'])[0]
            role = qs.get('role', [''])[0]
            sync = qs.get('sync', [''])[0]
            ih = qs.get('h', ['844'])[0]
            body = (WRAPPER.replace('{hash}', h)
                    .replace('{role}', role)
                    .replace('{sync}', sync)
                    .replace('{ih}', ih)
                    .replace('{token}', str(int(time.time() * 1000)))).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if parsed.path == '/__slow__.js':
            qs = urllib.parse.parse_qs(parsed.query)
            ms = int(qs.get('ms', ['3000'])[0])
            time.sleep(ms / 1000.0)
            body = b'// slow\n'
            self.send_response(200)
            self.send_header('Content-Type', 'application/javascript')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if parsed.path.startswith('/__tools__/'):
            name = os.path.basename(parsed.path)
            page = os.path.join(ROOT, 'tools', name)
            if os.path.isfile(page):
                with open(page, 'rb') as f:
                    body = f.read()
                self.send_response(200)
                self.send_header('Content-Type', 'text/html; charset=utf-8')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()
            return
        if parsed.path == '/__test__.html':
            page = os.path.join(ROOT, 'tools', 'test_page.html')
            with open(page, 'rb') as f:
                body = f.read()
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if parsed.path in ('/__sync__', '/__sync_get__'):
            qs = urllib.parse.parse_qs(parsed.query)
            if 'p' not in qs:
                # GET без параметров — дамп состояния мока (удобно для отладки)
                self._send_json(_mock_dump())
                return
            try:
                payload = json.loads(qs.get('p', [''])[0])
            except Exception:
                payload = None
            resp = _mock_handle(payload)
            text = json.dumps(resp, ensure_ascii=False)
            cb = qs.get('cb', [''])[0]
            if cb and not JSONP_CB_RE.match(cb):
                cb = ''
            if cb:
                body = (cb + '(' + text + ')').encode('utf-8')
                ctype = 'application/javascript; charset=utf-8'
            else:
                body = text.encode('utf-8')
                ctype = 'application/json; charset=utf-8'
            self.send_response(200)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if parsed.path == '/__sync_dump__':
            self._send_json(_mock_dump())
            return
        return super().do_GET()

    def _send_json(self, obj):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(200)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == '/__sync_reset__':
            _mock_reset()
            self._send_json({'ok': True})
            return
        if parsed.path == '/__sync_get__':
            # эмулируем «POST не поддерживается» — клиент должен уйти в JSONP через GET
            self.send_response(405)
            self.send_header('Content-Length', '0')
            self.end_headers()
            return
        if parsed.path == '/__sync__':
            length = int(self.headers.get('Content-Length') or 0)
            raw = self.rfile.read(length).decode('utf-8', 'replace')
            try:
                payload = json.loads(raw)
            except Exception:
                payload = None
            self._send_json(_mock_handle(payload))
            return
        if parsed.path == '/__result__':
            length = int(self.headers.get('Content-Length') or 0)
            data = self.rfile.read(length).decode('utf-8', 'replace')
            out = os.path.join(ROOT, '..', '_test_result.txt')
            with open(out, 'a', encoding='utf-8') as f:
                f.write(data + '\n')
            self.send_response(200)
            self.send_header('Content-Length', '2')
            self.end_headers()
            self.wfile.write(b'ok')
            return
        self.send_response(404)
        self.end_headers()


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8792
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.ThreadingTCPServer(('127.0.0.1', port), Handler) as srv:
        srv.serve_forever()


if __name__ == '__main__':
    main()

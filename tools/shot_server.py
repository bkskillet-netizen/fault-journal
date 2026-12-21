"""shot_server.py — dev-сервер для скриншотов.

Отдаёт файлы проекта и страницу-обёртку /__shot__.html?hash=<маршрут>, которая
показывает приложение в iframe и блокирует событие load на 3 c (скрипт /__slow__.js),
чтобы Firefox --screenshot успел снять уже отрисованный экран.
"""
import http.server
import json
import os
import socketserver
import sys
import threading
import time
import urllib.parse

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

# ---------- Мок синхронизации (тот же протокол, что у google/Code.gs) ----------
MOCK_SYNC_CODE = 'test-code'
MOCK_STORES = ('sections', 'cabinets', 'records')
# Ключи ролей (как лист _keys в Code.gs): ключ -> роль/имя
MOCK_KEYS = {
    'test-code': {'role': 'admin', 'name': 'Администратор'},
    'test-executor': {'role': 'executor', 'name': 'Исполнитель'},
    'test-operator': {'role': 'operator', 'name': 'Мастер цеха'},
}
# Поля записи, которые исполнитель менять не может (как RECORD_FROZEN_FIELDS в Code.gs)
MOCK_RECORD_FROZEN = ['id', 'createdAt', 'sectionId', 'sectionName', 'cabinetId', 'cabinetCode',
                      'location', 'type', 'severity', 'description', 'author', 'photos']
_mock_lock = threading.Lock()
_mock_state = {'srv': 0, 'stores': {s: {} for s in MOCK_STORES}}


def _mock_now():
    now = int(time.time() * 1000)
    _mock_state['srv'] = max(now, _mock_state['srv'] + 1)
    return _mock_state['srv']


def _mock_reset():
    with _mock_lock:
        _mock_state['srv'] = 0
        _mock_state['stores'] = {s: {} for s in MOCK_STORES}


def _norm_val(v):
    if v is None:
        return ''
    if isinstance(v, (dict, list)):
        return json.dumps(v, sort_keys=True, ensure_ascii=False)
    return v


def _mock_can_apply(role, store, existing, item):
    """Права по роли ключа (зеркало canApply() из google/Code.gs)."""
    is_delete = bool(item.get('deleted'))
    if role == 'admin':
        return True
    if store in ('sections', 'cabinets'):
        if is_delete:
            return False
        return existing is None
    if store == 'records':
        if is_delete:
            return False
        if existing is None:
            return True
        if existing.get('deleted'):
            return False
        if role == 'operator':
            return False
        if role == 'executor':
            for f in MOCK_RECORD_FROZEN:
                if _norm_val(item.get(f)) != _norm_val(existing.get(f)):
                    return False
            return True
        return False
    return False


def _mock_handle(payload):
    if not isinstance(payload, dict):
        return {'ok': False, 'error': 'bad_request'}
    info = MOCK_KEYS.get(payload.get('code'))
    if not info:
        return {'ok': False, 'error': 'bad_code'}
    role = info['role']
    since = payload.get('since')
    changes_in = payload.get('changes') or {}
    rejected = []
    with _mock_lock:
        st = _mock_state
        stores = st['stores']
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
                        continue
                    row = dict(it)
                    row['srv'] = _mock_now()
                    stores[store][it['id']] = row
        out = {}
        for store in MOCK_STORES:
            rows = []
            for row in stores[store].values():
                if since is None or (row.get('srv') or 0) > since:
                    rows.append(dict(row))
            out[store] = rows
        server_time = max(int(time.time() * 1000), st['srv'])
        return {'ok': True, 'serverTime': server_time, 'changes': out,
                'rejected': rejected, 'role': role, 'name': info['name']}


def _mock_dump():
    with _mock_lock:
        return {'ok': True, 'stores': {s: list(_mock_state['stores'][s].values()) for s in MOCK_STORES}}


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

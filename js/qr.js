/*!
 * qr.js — минимальный QR-кодер (байтовый режим, уровень коррекции M, версии 1–13).
 * Без внешних зависимостей; ES3-совместим (работает и в старых движках).
 * API: FJQR.encode(text) -> { size, modules }, FJQR.toCanvas(canvas, text, opts)
 */
(function (global) {
  'use strict';

  /* ---- Арифметика GF(256), полином 0x11D ---- */
  var EXP = [], LOG = [];
  (function () {
    var x = 1, i;
    for (i = 0; i < 256; i++) LOG[i] = 0;
    for (i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x = x << 1;
      if (x & 0x100) x = x ^ 0x11d;
    }
    for (i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  })();

  function gmul(a, b) {
    if (a === 0 || b === 0) return 0;
    return EXP[LOG[a] + LOG[b]];
  }

  /* Порождающий многочлен Рида–Соломона степени degree */
  function rsGen(degree) {
    var poly = [1], i, j, next;
    for (i = 0; i < degree; i++) {
      next = [];
      for (j = 0; j < poly.length + 1; j++) next[j] = 0;
      for (j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gmul(poly[j], EXP[i]);
      }
      poly = next;
    }
    return poly;
  }

  /* ECC-байты для блока данных */
  function rsEcc(data, ecCount) {
    var gen = rsGen(ecCount);
    var n = data.length, ec = ecCount, i, j, f;
    var buf = [];
    for (i = 0; i < n + ec; i++) buf[i] = i < n ? data[i] : 0;
    for (i = 0; i < n; i++) {
      f = buf[i];
      if (f !== 0) {
        for (j = 0; j < gen.length; j++) buf[i + j] ^= gmul(gen[j], f);
      }
    }
    return buf.slice(n);
  }

  /* Блоки Рида–Соломона для уровня M: [блоков, всего кодовых слов, слов данных] */
  var RS_M = {
    1: [[1, 26, 16]],
    2: [[1, 44, 28]],
    3: [[1, 70, 44]],
    4: [[2, 50, 32]],
    5: [[2, 67, 43]],
    6: [[4, 43, 27]],
    7: [[4, 49, 31]],
    8: [[2, 60, 38], [2, 61, 39]],
    9: [[3, 58, 36], [2, 59, 37]],
    10: [[4, 69, 43], [1, 70, 44]],
    11: [[1, 80, 50], [4, 81, 51]],
    12: [[6, 58, 36], [2, 59, 37]],
    13: [[8, 59, 37], [1, 60, 38]]
  };

  /* Координаты центров выравнивающих узоров */
  var ALIGN = {
    1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34],
    7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
    11: [6, 30, 54], 12: [6, 32, 58], 13: [6, 34, 62]
  };

  var MAX_VERSION = 13;

  function utf8Bytes(str) {
    var out = [], i, c;
    for (i = 0; i < str.length; i++) {
      c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) { out.push(0xc0 | (c >> 6)); out.push(0x80 | (c & 63)); }
      else { out.push(0xe0 | (c >> 12)); out.push(0x80 | ((c >> 6) & 63)); out.push(0x80 | (c & 63)); }
    }
    return out;
  }

  function dataCapacity(version) {
    var g = RS_M[version], i, cap = 0;
    for (i = 0; i < g.length; i++) cap += g[i][0] * g[i][2];
    return cap;
  }

  /* Длина счётчика символов в байтовом режиме: 8 бит для v1–9, 16 бит для v10–26 */
  function countBits(version) {
    return version >= 10 ? 16 : 8;
  }

  function pickVersion(len) {
    var v;
    for (v = 1; v <= MAX_VERSION; v++) {
      if (4 + countBits(v) + len * 8 <= dataCapacity(v) * 8) return v;
    }
    return 0;
  }

  /* Кодовые слова: данные + ECC, с чередованием блоков */
  function buildCodewords(bytes, version) {
    var groups = RS_M[version];
    var dataCap = dataCapacity(version);
    var bits = [], i, j, k, val;

    function pushBits(v, n) {
      var b;
      for (b = n - 1; b >= 0; b--) bits.push((v >> b) & 1);
    }

    pushBits(4, 4);            /* индикатор режима: байты */
    pushBits(bytes.length, countBits(version)); /* длина в байтах */
    for (i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);

    var totalBits = dataCap * 8;
    for (i = 0; i < 4 && bits.length < totalBits; i++) bits.push(0); /* терминатор */
    while (bits.length % 8 !== 0) bits.push(0);

    var data = [];
    for (i = 0; i < bits.length; i += 8) {
      val = 0;
      for (j = 0; j < 8; j++) val = (val << 1) | bits[i + j];
      data.push(val);
    }
    var pads = [0xec, 0x11], p = 0;
    while (data.length < dataCap) { data.push(pads[p]); p = 1 - p; }

    var dataBlocks = [], eccBlocks = [], offset = 0, block, cnt, total, dc, ec;
    for (i = 0; i < groups.length; i++) {
      cnt = groups[i][0]; total = groups[i][1]; dc = groups[i][2]; ec = total - dc;
      for (k = 0; k < cnt; k++) {
        block = data.slice(offset, offset + dc);
        offset += dc;
        dataBlocks.push(block);
        eccBlocks.push(rsEcc(block, ec));
      }
    }

    var out = [], maxDc = 0, maxEc = 0;
    for (i = 0; i < dataBlocks.length; i++) {
      if (dataBlocks[i].length > maxDc) maxDc = dataBlocks[i].length;
      if (eccBlocks[i].length > maxEc) maxEc = eccBlocks[i].length;
    }
    for (i = 0; i < maxDc; i++) {
      for (k = 0; k < dataBlocks.length; k++) if (i < dataBlocks[k].length) out.push(dataBlocks[k][i]);
    }
    for (i = 0; i < maxEc; i++) {
      for (k = 0; k < eccBlocks.length; k++) if (i < eccBlocks[k].length) out.push(eccBlocks[k][i]);
    }
    return out;
  }

  /* ---- Информация о формате (15 бит, BCH(15,5)) ---- */
  function bitLen(x) {
    var n = 0;
    while (x) { n++; x = x >>> 1; }
    return n;
  }

  function formatBits(mask) {
    /* уровень M -> биты 00, затем 3 бита маски */
    var data = mask;
    var d = data << 10;
    while (bitLen(d) - bitLen(0x537) >= 0) {
      d ^= 0x537 << (bitLen(d) - bitLen(0x537));
    }
    return ((data << 10) | d) ^ 0x5412;
  }

  /* ---- Информация о версии (18 бит, BCH(18,6), для версий 7+) ---- */
  function versionBits(version) {
    var rem = version, i;
    for (i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    return (version << 12) | rem;
  }

  /* ---- Функции маскирования ---- */
  function maskHit(mask, r, c) {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    }
  }

  /* ---- Построение матрицы модулей для заданной маски ---- */
  function buildMatrix(version, codewords, mask) {
    var n = 17 + 4 * version;
    var m = [], res = [], r, c, i;
    for (r = 0; r < n; r++) {
      m.push([]); res.push([]);
      for (c = 0; c < n; c++) { m[r][c] = false; res[r][c] = false; }
    }

    function set(rr, cc, dark) {
      if (rr < 0 || cc < 0 || rr >= n || cc >= n) return;
      m[rr][cc] = dark;
      res[rr][cc] = true;
    }

    function finder(r0, c0) {
      var dr, dc, rr, cc, dark;
      for (dr = -1; dr <= 7; dr++) {
        for (dc = -1; dc <= 7; dc++) {
          rr = r0 + dr; cc = c0 + dc;
          if (rr < 0 || cc < 0 || rr >= n || cc >= n) continue;
          dark = ((dr >= 0 && dr <= 6 && (dc === 0 || dc === 6)) ||
                  (dc >= 0 && dc <= 6 && (dr === 0 || dr === 6)) ||
                  (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
          set(rr, cc, dark);
        }
      }
    }

    finder(0, 0);
    finder(n - 7, 0);
    finder(0, n - 7);

    /* выравнивающие узоры */
    var pos = ALIGN[version], a, b, dr2, dc2;
    for (a = 0; a < pos.length; a++) {
      for (b = 0; b < pos.length; b++) {
        if (res[pos[a]][pos[b]]) continue;
        for (dr2 = -2; dr2 <= 2; dr2++) {
          for (dc2 = -2; dc2 <= 2; dc2++) {
            set(pos[a] + dr2, pos[b] + dc2, Math.max(Math.abs(dr2), Math.abs(dc2)) !== 1);
          }
        }
      }
    }

    /* синхронизирующие полосы */
    for (i = 8; i < n - 8; i++) {
      if (!res[6][i]) set(6, i, i % 2 === 0);
      if (!res[i][6]) set(i, 6, i % 2 === 0);
    }

    /* информация о формате (уровень M) */
    var fbits = formatBits(mask), bit;
    for (i = 0; i < 15; i++) {
      bit = ((fbits >> i) & 1) === 1;
      if (i < 6) set(i, 8, bit);
      else if (i < 8) set(i + 1, 8, bit);
      else set(n - 15 + i, 8, bit);

      if (i < 8) set(8, n - i - 1, bit);
      else if (i < 9) set(8, 15 - i, bit);
      else set(8, 15 - i - 1, bit);
    }
    set(n - 8, 8, true); /* тёмный модуль */

    /* информация о версии (v7+): 18 бит, без маски, два блока 6×3 */
    if (version >= 7) {
      var vbits = versionBits(version), vbit;
      for (i = 0; i < 18; i++) {
        vbit = ((vbits >> i) & 1) === 1;
        set(n - 11 + (i % 3), Math.floor(i / 3), vbit);
        set(Math.floor(i / 3), n - 11 + (i % 3), vbit);
      }
    }

    /* размещение данных «змейкой» */
    var totalBits = codewords.length * 8;
    var bitIdx = 0;
    function nextBit() {
      var v = 0;
      if (bitIdx < totalBits) v = (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
      bitIdx++;
      return v === 1;
    }

    var inc = -1, row = n - 1, col, k, cx, dark2;
    for (col = n - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      for (;;) {
        for (k = 0; k < 2; k++) {
          cx = col - k;
          if (!res[row][cx]) {
            dark2 = nextBit();
            if (maskHit(mask, row, cx)) dark2 = !dark2;
            m[row][cx] = dark2;
            res[row][cx] = true;
          }
        }
        row += inc;
        if (row < 0 || row >= n) { row -= inc; inc = -inc; break; }
      }
    }
    return m;
  }

  /* ---- Оценка штрафа (выбор лучшей маски) ---- */
  function penalty(m) {
    var n = m.length, r, c, run, v, darkCount;
    var score = 0;

    for (r = 0; r < n; r++) {
      run = 1;
      for (c = 1; c < n; c++) {
        if (m[r][c] === m[r][c - 1]) { run++; if (run === 5) score += 3; else if (run > 5) score += 1; }
        else run = 1;
      }
    }
    for (c = 0; c < n; c++) {
      run = 1;
      for (r = 1; r < n; r++) {
        if (m[r][c] === m[r - 1][c]) { run++; if (run === 5) score += 3; else if (run > 5) score += 1; }
        else run = 1;
      }
    }
    for (r = 0; r < n - 1; r++) {
      for (c = 0; c < n - 1; c++) {
        v = m[r][c];
        if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) score += 3;
      }
    }
    for (r = 0; r < n; r++) {
      for (c = 0; c < n; c++) {
        if (c + 6 < n) {
          if (m[r][c] && !m[r][c + 1] && m[r][c + 2] && m[r][c + 3] && m[r][c + 4] && !m[r][c + 5] && m[r][c + 6]) score += 40;
        }
        if (r + 6 < n) {
          if (m[r][c] && !m[r + 1][c] && m[r + 2][c] && m[r + 3][c] && m[r + 4][c] && !m[r + 5][c] && m[r + 6][c]) score += 40;
        }
      }
    }
    darkCount = 0;
    for (r = 0; r < n; r++) for (c = 0; c < n; c++) if (m[r][c]) darkCount++;
    score += Math.floor(Math.abs(darkCount * 100 / (n * n) - 50) / 5) * 10;
    return score;
  }

  /* ---- Кодирование строки в матрицу ---- */
  function encode(text) {
    var bytes = utf8Bytes(String(text));
    var version = pickVersion(bytes.length);
    if (!version) throw new Error('Слишком длинный текст для QR (максимум 331 байт)');
    var codewords = buildCodewords(bytes, version);
    var best = null, bestScore = Infinity, mask, mat, s;
    for (mask = 0; mask < 8; mask++) {
      mat = buildMatrix(version, codewords, mask);
      s = penalty(mat);
      if (s < bestScore) { bestScore = s; best = mat; }
    }
    return { size: best.length, modules: best };
  }

  /* ---- Отрисовка на canvas ---- */
  function toCanvas(canvas, text, opts) {
    opts = opts || {};
    var quiet = opts.quiet == null ? 4 : opts.quiet;
    var scale = opts.scale || 8;
    var qr = encode(text);
    var total = qr.size + quiet * 2;
    canvas.width = total * scale;
    canvas.height = total * scale;
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = opts.light || '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = opts.dark || '#000000';
    for (var r = 0; r < qr.size; r++) {
      for (var c = 0; c < qr.size; c++) {
        if (qr.modules[r][c]) ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
      }
    }
    return qr;
  }

  global.FJQR = { encode: encode, toCanvas: toCanvas };


})(typeof window !== 'undefined' ? window : this);

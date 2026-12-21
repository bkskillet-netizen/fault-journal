"""qr_verify.py — независимый декодер матриц QR (байтовый режим, уровень M, версии 1-13).

Проверяет js/qr.js: читает выгрузку qr_dump.js и восстанавливает текст,
контролируя формат, маску, информацию о версии (v7+), зигзаг, де-интерливинг
и синдромы Рида-Соломона.
"""
import re
import sys

RS_M = {
    1: [(1, 26, 16)],
    2: [(1, 44, 28)],
    3: [(1, 70, 44)],
    4: [(2, 50, 32)],
    5: [(2, 67, 43)],
    6: [(4, 43, 27)],
    7: [(4, 49, 31)],
    8: [(2, 60, 38), (2, 61, 39)],
    9: [(3, 58, 36), (2, 59, 37)],
    10: [(4, 69, 43), (1, 70, 44)],
    11: [(1, 80, 50), (4, 81, 51)],
    12: [(6, 58, 36), (2, 59, 37)],
    13: [(8, 59, 37), (1, 60, 38)],
}
ALIGN = {
    1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34],
    7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
    11: [6, 30, 54], 12: [6, 32, 58], 13: [6, 34, 62],
}

# GF(256), полином 0x11D
EXP = [0] * 512
LOG = [0] * 256
x = 1
for _i in range(255):
    EXP[_i] = x
    LOG[x] = _i
    x <<= 1
    if x & 0x100:
        x ^= 0x11D
for _i in range(255, 512):
    EXP[_i] = EXP[_i - 255]


def gmul(a, b):
    if a == 0 or b == 0:
        return 0
    return EXP[LOG[a] + LOG[b]]


def rs_syndromes(block, ec):
    for i in range(ec):
        s = 0
        for b in block:
            s = gmul(s, EXP[i]) ^ b
        if s != 0:
            return False, i
    return True, -1


def mask_fn(mask, r, c):
    if mask == 0: return (r + c) % 2 == 0
    if mask == 1: return r % 2 == 0
    if mask == 2: return c % 3 == 0
    if mask == 3: return (r + c) % 3 == 0
    if mask == 4: return (r // 2 + c // 3) % 2 == 0
    if mask == 5: return (r * c) % 2 + (r * c) % 3 == 0
    if mask == 6: return ((r * c) % 2 + (r * c) % 3) % 2 == 0
    return ((r + c) % 2 + (r * c) % 3) % 2 == 0


def _bl(v):
    n = 0
    while v:
        n += 1
        v >>= 1
    return n


def format_bits(mask):
    data = mask  # уровень M = 00
    d = data << 10
    while _bl(d) - _bl(0x537) >= 0:
        d ^= 0x537 << (_bl(d) - _bl(0x537))
    return ((data << 10) | d) ^ 0x5412


def version_bits(version):
    """18-битная информация о версии (BCH(18,6)), версии 7+"""
    rem = version
    for _ in range(12):
        rem = (rem << 1) ^ ((rem >> 11) * 0x1F25)
    return (version << 12) | rem


def decode(rows):
    n = len(rows)
    m = [[ch == '1' for ch in row] for row in rows]
    version = (n - 17) // 4

    # информация о формате: вертикальная копия
    fb = 0
    for i in range(15):
        if i < 6:
            r, c = i, 8
        elif i < 8:
            r, c = i + 1, 8
        else:
            r, c = n - 15 + i, 8
        if m[r][c]:
            fb |= 1 << i
    # горизонтальная копия
    fb2 = 0
    for i in range(15):
        if i < 8:
            r, c = 8, n - i - 1
        elif i < 9:
            r, c = 8, 15 - i
        else:
            r, c = 8, 15 - i - 1
        if m[r][c]:
            fb2 |= 1 << i
    assert fb == fb2, f"format copies differ: {fb:015b} vs {fb2:015b}"
    raw = fb ^ 0x5412
    data5 = raw >> 10
    mask = data5 & 7
    level = data5 >> 3
    assert level == 0, f"ECC level bits {level:02b} != 00 (M)"
    assert fb == format_bits(mask), f"format BCH mismatch: {fb:015b}"
    assert m[n - 8][8] is True, "dark module missing"

    # информация о версии (v7+): 18 бит, два блока 6×3
    if version >= 7:
        vb1 = 0
        vb2 = 0
        for i in range(18):
            r1, c1 = n - 11 + (i % 3), i // 3
            r2, c2 = i // 3, n - 11 + (i % 3)
            assert m[r1][c1] == m[r2][c2], f"version info copies differ at bit {i}"
            if m[r1][c1]:
                vb1 |= 1 << i
            if m[r2][c2]:
                vb2 |= 1 << i
        assert vb1 == version_bits(version), f"version info mismatch: {vb1:018b} vs {version_bits(version):018b}"

    # карта служебных модулей
    res = [[False] * n for _ in range(n)]

    def mark(r, c):
        if 0 <= r < n and 0 <= c < n:
            res[r][c] = True

    for r0, c0 in [(0, 0), (n - 7, 0), (0, n - 7)]:
        for dr in range(-1, 8):
            for dc in range(-1, 8):
                mark(r0 + dr, c0 + dc)
    pos = ALIGN[version]
    for ra in pos:
        for ca in pos:
            if res[ra][ca]:
                continue
            for dr in range(-2, 3):
                for dc in range(-2, 3):
                    mark(ra + dr, ca + dc)
    for i in range(8, n - 8):
        mark(6, i)
        mark(i, 6)
    for i in range(15):
        if i < 6:
            mark(i, 8)
        elif i < 8:
            mark(i + 1, 8)
        else:
            mark(n - 15 + i, 8)
        if i < 8:
            mark(8, n - i - 1)
        elif i < 9:
            mark(8, 15 - i)
        else:
            mark(8, 15 - i - 1)
    mark(n - 8, 8)
    if version >= 7:
        for i in range(18):
            mark(n - 11 + (i % 3), i // 3)
            mark(i // 3, n - 11 + (i % 3))

    # чтение битов данных «змейкой»
    bits = []
    inc = -1
    row = n - 1
    col = n - 1
    while col > 0:
        if col == 6:
            col -= 1
        while True:
            for k in range(2):
                cx = col - k
                if not res[row][cx]:
                    bit = m[row][cx]
                    if mask_fn(mask, row, cx):
                        bit = not bit
                    bits.append(1 if bit else 0)
            row += inc
            if row < 0 or row >= n:
                row -= inc
                inc = -inc
                break
        col -= 2

    groups = RS_M[version]
    total_cw = sum(cnt * total for cnt, total, _dc in groups)
    assert len(bits) >= total_cw * 8, f"not enough data modules: {len(bits)}"
    cw = []
    for i in range(total_cw):
        v = 0
        for j in range(8):
            v = (v << 1) | bits[i * 8 + j]
        cw.append(v)

    # де-интерливинг блоков
    blocks = []
    for cnt, total, dc in groups:
        ec = total - dc
        for _ in range(cnt):
            blocks.append({'dc': dc, 'ec': ec, 'data': [], 'ecc': []})
    idx = 0
    for i in range(max(b['dc'] for b in blocks)):
        for b in blocks:
            if i < b['dc']:
                b['data'].append(cw[idx])
                idx += 1
    for i in range(max(b['ec'] for b in blocks)):
        for b in blocks:
            if i < b['ec']:
                b['ecc'].append(cw[idx])
                idx += 1
    assert idx == total_cw, (idx, total_cw)

    for b in blocks:
        ok, at = rs_syndromes(b['data'] + b['ecc'], b['ec'])
        assert ok, f"RS syndrome check failed at {at}"

    dbits = []
    for b in blocks:
        for byte in b['data']:
            for j in range(7, -1, -1):
                dbits.append((byte >> j) & 1)

    def take(k):
        v = 0
        for _ in range(k):
            v = (v << 1) | dbits.pop(0)
        return v

    mode = take(4)
    assert mode == 4, f"mode {mode} != byte(4)"
    length = take(16 if version >= 10 else 8)
    out = bytearray()
    for _ in range(length):
        out.append(take(8))
    return out.decode('utf-8'), version, mask


def main():
    path = sys.argv[1]
    lines = open(path, encoding='utf-8').read().splitlines()
    i = 0
    ok_all = True
    checked = 0
    while i < len(lines):
        m = re.match(r'^TEXT_HEX ([0-9a-f]*) SIZE (\d+)$', lines[i])
        if m:
            text = bytes.fromhex(m.group(1)).decode('utf-8')
            size = int(m.group(2))
            rows = lines[i + 1:i + 1 + size]
            assert len(rows) == size
            got, version, mask = decode(rows)
            ok = got == text
            ok_all = ok_all and ok
            checked += 1
            label = text if len(text) <= 48 else text[:45] + '...'
            print(f"{'OK' if ok else 'MISMATCH'}: '{label}' len={len(text.encode('utf-8'))} (v{version}, mask {mask})")
            i += 1 + size
        elif lines[i].startswith('ERROR_EXPECTED'):
            raised = lines[i].endswith('RAISED') and 'NOT_RAISED' not in lines[i]
            ok_all = ok_all and raised
            checked += 1
            print(('OK' if raised else 'FAIL') + ': ' + lines[i])
            i += 1
        else:
            i += 1
    print(f"checked: {checked}")
    sys.exit(0 if ok_all and checked else 1)


if __name__ == '__main__':
    main()


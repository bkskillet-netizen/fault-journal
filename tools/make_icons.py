"""make_icons.py — генерация иконок PWA (icon-192.png, icon-512.png) через Pillow."""
from PIL import Image, ImageDraw
import os

BASE = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'icons')


def make(size, path):
    img = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    m = int(size * 0.07)
    r = int(size * 0.22)
    d.rounded_rectangle([m, m, size - m - 1, size - m - 1], radius=r, fill=(29, 78, 216, 255))
    pts = [(0.58, 0.16), (0.28, 0.56), (0.47, 0.56), (0.40, 0.86), (0.73, 0.44), (0.54, 0.44)]
    d.polygon([(int(x * size), int(y * size)) for x, y in pts], fill=(250, 204, 21, 255))
    img.save(path)


def main():
    os.makedirs(BASE, exist_ok=True)
    for s in (192, 512):
        p = os.path.join(BASE, 'icon-%d.png' % s)
        make(s, p)
        print('saved', p)


if __name__ == '__main__':
    main()

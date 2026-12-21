// qr_dump.js — прогон qr.js под JScript (cscript) и выгрузка матриц в текстовый файл
var fso = new ActiveXObject("Scripting.FileSystemObject");
var here = fso.GetParentFolderName(WScript.ScriptFullName);
var qrPath = fso.BuildPath(here, "..\\js\\qr.js");
var outPath = fso.BuildPath(here, "..\\_qr_matrix.txt");

var src = fso.OpenTextFile(qrPath, 1).ReadAll();
var window = this;
eval(src);

function repeat(ch, n) { var s = ""; for (var i = 0; i < n; i++) s += ch; return s; }

/* UTF-8 байты строки в hex — чтобы текст не зависел от кодировки консоли/файла */
function utf8hex(s) {
  var out = "", i, j, c, bytes;
  for (i = 0; i < s.length; i++) {
    c = s.charCodeAt(i);
    bytes = [];
    if (c < 0x80) bytes.push(c);
    else if (c < 0x800) { bytes.push(0xc0 | (c >> 6)); bytes.push(0x80 | (c & 63)); }
    else { bytes.push(0xe0 | (c >> 12)); bytes.push(0x80 | ((c >> 6) & 63)); bytes.push(0x80 | (c & 63)); }
    for (j = 0; j < bytes.length; j++) out += (bytes[j] < 16 ? "0" : "") + bytes[j].toString(16);
  }
  return out;
}

/* кириллица через коды символов (исходник скрипта — ANSI) */
var cyrName = String.fromCharCode(0x418, 0x432, 0x430, 0x43D, 0x43E, 0x432, 32, 0x418, 46, 0x418, 46); // "Иванов И.И."
var cyrSec = String.fromCharCode(0x426, 0x435, 0x445, 32, 49); // "Цех 1"
var invite = "https://bkskillet-netizen.github.io/fault-journal/#/join?u=https://script.google.com/macros/s/AKfycbx1234567890abcdefghijklmnopqrstuvwxyzABCDEF/exec&k=abcdef0123456789&n="
  + cyrName + "&s=" + cyrSec;

var texts = [
  "FJ-DEMO001",
  "FJ-A1B2C3D4",
  "FJ-ZZZZZZZZ",
  "A" + repeat("B", 19),
  repeat("Q", 60),
  repeat("W", 100),
  repeat("A", 106),   // ровно v6
  repeat("B", 107),   // v7
  repeat("C", 122),   // ровно v7
  repeat("D", 123),   // v8
  repeat("E", 152),   // ровно v8
  repeat("F", 153),   // v9
  repeat("G", 180),   // ровно v9
  repeat("H", 181),   // v10 (16-битная длина)
  repeat("I", 213),   // ровно v10
  repeat("J", 214),   // v11
  repeat("K", 251),   // ровно v11
  repeat("L", 252),   // v12
  repeat("M", 287),   // ровно v12
  repeat("N", 288),   // v13
  repeat("O", 331),   // ровно v13 (максимум)
  invite              // реалистичная ссылка-приглашение с кириллицей
];
var out = fso.CreateTextFile(outPath, true);
for (var t = 0; t < texts.length; t++) {
  var qr = FJQR.encode(texts[t]);
  out.WriteLine("TEXT_HEX " + utf8hex(texts[t]) + " SIZE " + qr.size);
  for (var r = 0; r < qr.size; r++) {
    var line = "";
    for (var c = 0; c < qr.size; c++) line += qr.modules[r][c] ? "1" : "0";
    out.WriteLine(line);
  }
}
/* слишком длинный текст должен приводить к ошибке кодировщика */
try {
  FJQR.encode(repeat("Z", 332));
  out.WriteLine("ERROR_EXPECTED 332 NOT_RAISED");
} catch (e) {
  out.WriteLine("ERROR_EXPECTED 332 RAISED");
}
out.Close();
WScript.Echo("OK " + outPath);

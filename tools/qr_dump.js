// qr_dump.js — прогон qr.js под JScript (cscript) и выгрузка матриц в текстовый файл
var fso = new ActiveXObject("Scripting.FileSystemObject");
var here = fso.GetParentFolderName(WScript.ScriptFullName);
var qrPath = fso.BuildPath(here, "..\\js\\qr.js");
var outPath = fso.BuildPath(here, "..\\_qr_matrix.txt");

var src = fso.OpenTextFile(qrPath, 1).ReadAll();
var window = this;
eval(src);

function repeat(ch, n) { var s = ""; for (var i = 0; i < n; i++) s += ch; return s; }
var texts = ["FJ-DEMO001", "FJ-A1B2C3D4", "FJ-ZZZZZZZZ", "A" + repeat("B", 19), repeat("Q", 60), repeat("W", 100)];
var out = fso.CreateTextFile(outPath, true);
for (var t = 0; t < texts.length; t++) {
  var qr = FJQR.encode(texts[t]);
  out.WriteLine("TEXT " + texts[t] + " SIZE " + qr.size);
  for (var r = 0; r < qr.size; r++) {
    var line = "";
    for (var c = 0; c < qr.size; c++) line += qr.modules[r][c] ? "1" : "0";
    out.WriteLine(line);
  }
}
out.Close();
WScript.Echo("OK " + outPath);

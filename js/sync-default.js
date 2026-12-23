/* sync-default.js — адрес веб-приложения (Apps Script) по умолчанию.
 * После переустановки приложения или на новом устройстве URL подставляется сам —
 * пользователю остаётся ввести свой личный код входа (ключ). Ключи здесь не хранятся:
 * URL веб-приложения — не секрет, доступ даёт только ключ (лист _keys).
 * Чтобы сменить сервер — поправьте url ниже (или введите адрес вручную в приложении). */
window.FJ_SYNC_DEFAULT = {
  url: 'https://script.google.com/macros/s/AKfycbxaYTljoyuxG4VV4k6qdaEgqPLlAIq9WMfR1prIKhqupJFCUU712DS4Ix6VP9pMsQA/exec'
};

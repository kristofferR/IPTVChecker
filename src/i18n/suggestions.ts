/**
 * First-run language prompt strings (`languagePrompt.available` and
 * `languagePrompt.switchTo`) for every supported locale.
 *
 * Kept in a tiny table (~1.5 KB) so first-run launches on a non-English OS
 * can show the prompt without downloading and flattening a full 50-95 KB
 * locale catalog. `tests/i18n.test.ts` verifies this table stays in sync
 * with every locale catalog.
 */
export const LANGUAGE_SUGGESTION_COPY = {
  en: {
    available: "IPTV Checker is available in English.",
    switchTo: "Switch to English",
  },
  id: {
    available: "IPTV Checker tersedia dalam bahasa Indonesia.",
    switchTo: "Beralih ke bahasa Indonesia",
  },
  de: {
    available: "IPTV Checker gibt es auf Deutsch.",
    switchTo: "Auf Deutsch wechseln",
  },
  es: {
    available: "IPTV Checker está disponible en español.",
    switchTo: "Cambiar a español",
  },
  fr: {
    available: "IPTV Checker est disponible en français.",
    switchTo: "Passer en français",
  },
  it: {
    available: "IPTV Checker è disponibile in italiano.",
    switchTo: "Passa all'italiano",
  },
  pl: {
    available: "IPTV Checker jest dostępny po polsku.",
    switchTo: "Przełącz na polski",
  },
  "pt-BR": {
    available: "O IPTV Checker está disponível em português.",
    switchTo: "Mudar para português",
  },
  vi: {
    available: "IPTV Checker đã có bản tiếng Việt.",
    switchTo: "Chuyển sang tiếng Việt",
  },
  tr: {
    available: "IPTV Checker Türkçe olarak kullanılabilir.",
    switchTo: "Türkçeye geç",
  },
  ru: {
    available: "IPTV Checker доступен на русском.",
    switchTo: "Переключить на русский",
  },
  uk: {
    available: "IPTV Checker доступний українською.",
    switchTo: "Перейти на українську",
  },
  ar: {
    available: "IPTV Checker متوفر باللغة العربية.",
    switchTo: "التبديل إلى العربية",
  },
  fa: {
    available: "IPTV Checker به زبان فارسی در دسترس است.",
    switchTo: "تغییر به فارسی",
  },
  "zh-CN": {
    available: "IPTV Checker 提供简体中文版本。",
    switchTo: "切换到简体中文",
  },
} as const;

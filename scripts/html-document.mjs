/**
 * Minimal HTML document wrapper for the generated wiki galleries.
 * GitHub renders the inner tables either way, but the files stay self-describing.
 */

/**
 * @param {unknown} text
 */
export function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Decode filename escapes for visible labels without repeatedly decoding literal percent text.
 * Keep filesystem/URL filenames encoded; this is only for text and alt attributes.
 * @param {unknown} text
 */
export function decodeFilenameDisplay(text) {
  const value = String(text);
  try {
    return decodeURIComponent(value);
  } catch {
    // Decode valid escapes even if a separate malformed `%` exists in the filename.
    return value.replace(/%[0-9A-F]{2}/gi, (encoded) => {
      try {
        return decodeURIComponent(encoded);
      } catch {
        return encoded;
      }
    });
  }
}

/**
 * @param {{ title: string, body: string, lang?: string }} options
 */
export function wrapHtmlDocument({ title, body, lang = "en" }) {
  return [
    "<!DOCTYPE html>",
    `<html lang="${escapeHtml(lang)}">`,
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    "</head>",
    "<body>",
    body.replace(/\n$/, ""),
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

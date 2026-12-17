// A provider may put a full subscription key in a device config comment.
// Only inspect INI profiles. Other imports use '#' in URLs and profile names.
export function profilePreview(text: string): string {
  const key = /vpn:\/\//i;
  if (!key.test(text)) return text;
  const firstSetting = text.match(/^[^\S\r\n]*[^\s#;].*/m)?.[0];
  if (firstSetting?.split("#", 1)[0].trim() !== "[Interface]") return text;

  return text.replace(/[^\r\n]+(\r\n?|\n)?/g, (line: string, ending = "") => {
    const start = line.trimStart().startsWith(";") ? 0 : line.indexOf("#");
    if (start < 0 || !key.test(line.slice(start))) return line;
    const setting = line.slice(0, start).trimEnd();
    return setting ? setting + ending : "";
  });
}

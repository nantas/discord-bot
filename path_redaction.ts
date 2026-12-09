const inlineSlash = String.raw`(?:/|%2f|\\+/|\\+u002f)`;
const localRoots = "Users|Volumes|private|tmp|var|opt|home|etc|Library|Applications|System|dev|usr";
const localPathPrefix = `(?:file:${inlineSlash}${inlineSlash}|~${inlineSlash}|${inlineSlash}(?:${localRoots})${inlineSlash})`;
const quotedLocalPaths = ['"', "'", "`"].map(quote => ({
  pattern: new RegExp(String.raw`${quote}${localPathPrefix}[^\r\n${quote}<>]*${quote}`, "gi"),
  replacement: `${quote}[LOCAL PATH]${quote}`,
}));
const inlineLocalPath = new RegExp(
  String.raw`(?<![\w./%\\-])${localPathPrefix}[^\s"'\x60<>()\[\]{},;。，；：、！？（）【】「」《》]+`,
  "gi",
);

export function redactInlineLocalPaths(value: string): string {
  for (const { pattern, replacement } of quotedLocalPaths) value = value.replace(pattern, replacement);
  return value.replace(inlineLocalPath, path => `[LOCAL PATH]${path.match(/[.:!?]+$/)?.[0] ?? ""}`);
}

export function redactLocalPaths(value: string, embedded = false): string {
  value = value.replace(/(?:\\+\/|\\+u002f)(?:Users|Volumes|private|home)(?:\\+\/|\\+u002f|\/)[^\r\n"'`<>]*/gi, '[LOCAL PATH]');
  if (embedded) {
    value = value.replace(/(?:file:\/\/)?(?:\/|%2f)(?:Users|Volumes|private|tmp|var|opt|home|etc|Library|Applications|System|dev|usr)(?:\/|%2f)[^\r\n"'`<>]*/gi, '[LOCAL PATH]');
  }
  return value.replace(/(?:file:\/\/)?(?:\/|%2f)(?:Users|Volumes)(?:\/|%2f)[^\r\n"'`<>]*/gi, '[LOCAL PATH]')
    .replace(/(?:file:\/\/\/|(?<![\w./%-])(?:~\/|(?:\/|%2f)(?:private|tmp|var|opt|home|etc|Library|Applications|System|dev|usr)(?:\/|%2f)))[^\r\n"'`<>]*/gi, '[LOCAL PATH]');
}

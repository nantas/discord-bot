const inlineSlash = String.raw`(?:/|%2f|\\+/|\\+u002f)`;
const localRoots = "Users|Volumes|private|tmp|var|opt|home|etc|Library|Applications|System|dev|usr";
const localPathPrefix = `(?:file:${inlineSlash}${inlineSlash}|~${inlineSlash}|${inlineSlash}(?:${localRoots})${inlineSlash})`;
const quotedLocalPath = new RegExp(String.raw`(["'\x60])${localPathPrefix}[^\r\n"'\x60<>]*\1`, "gi");
const inlineLocalPath = new RegExp(
  String.raw`(?<![\w./%\\-])${localPathPrefix}[^\s"'\x60<>()\[\]{},;。，；：、！？（）【】「」《》]+`,
  "gi",
);

export function redactInlineLocalPaths(value: string): string {
  return value.replace(quotedLocalPath, "$1[LOCAL PATH]$1")
    .replace(inlineLocalPath, path => `[LOCAL PATH]${path.match(/[.:!?]+$/)?.[0] ?? ""}`);
}

export function redactLocalPaths(value: string, embedded = false): string {
  value = value.replace(/(?:\\+\/|\\+u002f)(?:Users|Volumes|private|home)(?:\\+\/|\\+u002f|\/)[^\r\n"'`<>]*/gi, '[LOCAL PATH]');
  if (embedded) {
    value = value.replace(/(?:file:\/\/)?(?:\/|%2f)(?:Users|Volumes|private|tmp|var|opt|home|etc|Library|Applications|System|dev|usr)(?:\/|%2f)[^\r\n"'`<>]*/gi, '[LOCAL PATH]');
  }
  return value.replace(/(?:file:\/\/)?(?:\/|%2f)(?:Users|Volumes)(?:\/|%2f)[^\r\n"'`<>]*/gi, '[LOCAL PATH]')
    .replace(/(?:file:\/\/\/|(?<![\w./%-])(?:~\/|(?:\/|%2f)(?:private|tmp|var|opt|home|etc|Library|Applications|System|dev|usr)(?:\/|%2f)))[^\r\n"'`<>]*/gi, '[LOCAL PATH]');
}

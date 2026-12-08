export function redactLocalPaths(value: string, embedded = false): string {
  value = value.replace(/(?:\\+\/|\\+u002f)(?:Users|Volumes|private|home)(?:\\+\/|\\+u002f|\/)[^\r\n"'`<>]*/gi, '[LOCAL PATH]');
  if (embedded) {
    value = value.replace(/(?:file:\/\/)?(?:\/|%2f)(?:Users|Volumes|private|tmp|var|opt|home|etc|Library|Applications|System|dev|usr)(?:\/|%2f)[^\r\n"'`<>]*/gi, '[LOCAL PATH]');
  }
  return value.replace(/(?:file:\/\/)?(?:\/|%2f)(?:Users|Volumes)(?:\/|%2f)[^\r\n"'`<>]*/gi, '[LOCAL PATH]')
    .replace(/(?:file:\/\/\/|(?<![\w./%-])(?:~\/|(?:\/|%2f)(?:private|tmp|var|opt|home|etc|Library|Applications|System|dev|usr)(?:\/|%2f)))[^\r\n"'`<>]*/gi, '[LOCAL PATH]');
}

// Offsets count UTF-16 code units. Leave a split character for the next
// page, or include it when it is the only way for a one-unit page to advance.
export function cut(value: string, length: number, offset = 0) {
  let end = Math.min(value.length, offset + length);
  if (end > offset && end < value.length) {
    const next = value.charCodeAt(end);
    if (next >= 0xdc00 && next <= 0xdfff) end += end === offset + 1 ? 1 : -1;
  }
  return { content: value.slice(offset, end), offset: end, truncated: end < value.length };
}

export function shorten(value?: string, limit = 200) { return value === undefined ? undefined : cut(value, limit).content; }

// Editors can leave zero-width spaces or direction marks in otherwise empty
// bodies. Test the whole value without stripping joiners from words or emoji.
export function hasVisibleText(value: string) {
  return /[^\s\p{Default_Ignorable_Code_Point}]/u.test(value);
}

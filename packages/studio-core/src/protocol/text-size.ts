// How much text there is, by the kinds of character that make a difference to a
// tokenizer. It says nothing of what the text is, so a host can give it for what
// may not be quoted. What it comes to in tokens is said in context/tokens.ts.

export interface TextSize {
  /** ASCII letters and blanks. */
  letters: number;
  /** All other ASCII: digits, brackets, signs. */
  signs: number;
  /** UTF-16 units beyond ASCII, as in Chinese. An emoji has two or more. */
  wide: number;
}
/** With the pictures in it, whose size in tokens the file does not say. */
export interface ContentSize extends TextSize { images: number }

export function sizeOf(text: string): TextSize {
  let [letters, wide] = [0, 0];
  for (let at = 0; at < text.length; at += 1) {
    const unit = text.charCodeAt(at);
    if (unit > 0x7f) wide += 1;
    else if (unit <= 0x20 || ((unit | 0x20) >= 0x61 && (unit | 0x20) <= 0x7a)) letters += 1;
  }
  return { letters, signs: text.length - letters - wide, wide };
}

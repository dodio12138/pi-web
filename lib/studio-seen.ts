// Names and contents of files as Studio shows them: whatever cannot be seen gets
// its number (M4-ADR-0068). For the page and for the process beside the server.

export const seen = (text: string): string => text.replace(/[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Co}\p{Zl}\p{Zp}]/gu, (character) => (character === "\n" || character === "\t" ? character : `⟦U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟧`));
export const seenName = (name: string): string => seen(name).replaceAll("\n", "⟦U+000A⟧").replaceAll("\t", "⟦U+0009⟧");

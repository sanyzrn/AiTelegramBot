/** Per-update final reaction chosen by deeper handlers; the outer router sends it.
 *  Entries are deleted when read, so the map never grows beyond in-flight updates. */
const finals = new Map<number, string>();

export function setFinalReaction(update: number, emoji: string) {
  if (Number.isSafeInteger(update) && update > 0 && emoji) finals.set(update, emoji);
}

export function takeFinalReaction(update: number): string | undefined {
  const emoji = finals.get(update);
  finals.delete(update);
  return emoji;
}

/**
 * Escape LIKE/ILIKE wildcards so a user-supplied search term is matched
 * literally. Pair with `... ILIKE :pattern ESCAPE '\'` in SQL.
 */
export const escapeLike = (raw: string): string =>
  raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);

export const likeContains = (raw: string): string => `%${escapeLike(raw)}%`;

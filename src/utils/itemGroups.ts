import type { IUser } from "../models/User.js";

/**
 * Categories that share their item lists (Breakfast · Lunch · Dinner): picking items for one
 * offers the others' items too. Kept per user as groups of category ids (`User.itemGroups`), so
 * shared default categories can be grouped without touching anyone else's.
 */

/** The other categories `categoryId` shares items with. */
export function sharesItemsWith(user: Pick<IUser, "itemGroups">, categoryId: string): string[] {
  const group = (user.itemGroups ?? []).find((g) => g.some((id) => String(id) === categoryId));
  return group ? group.map(String).filter((id) => id !== categoryId) : [];
}

/**
 * Make `categoryId`'s group exactly itself + `others`. Each of them leaves whatever group it was
 * in; groups left with a single category are dropped.
 */
export function setSharesItemsWith(user: IUser, categoryId: string, others: string[]): void {
  const moving = new Set([categoryId, ...others]);
  const groups = (user.itemGroups ?? [])
    .map((g) => g.map(String).filter((id) => !moving.has(id)))
    .filter((g) => g.length > 1);
  const mine = [...new Set(others.filter((id) => id !== categoryId))];
  if (mine.length) groups.push([categoryId, ...mine]);
  user.set("itemGroups", groups);
}

/** A default category was cloned to the user's own: its id changes everywhere it's grouped. */
export function renameInItemGroups(user: IUser, fromId: string, toId: string): void {
  user.set("itemGroups", (user.itemGroups ?? []).map((g) => g.map((id) => (String(id) === fromId ? toId : String(id)))));
}

import mongoose from "mongoose";
import { Category } from "../models/Category.js";

/**
 * The user's categories marked "Counts as savings" (e.g. Sent home): money set aside, not spent.
 * Their entries still move account balances, but stay out of Spent totals and budgets.
 */
export async function savingsCategoryIds(userId: string): Promise<mongoose.Types.ObjectId[]> {
  return Category.find({ userId, isSavings: true }).distinct("_id");
}

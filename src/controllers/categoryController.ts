import type { Request, Response } from "express";
import mongoose from "mongoose";
import { Category } from "../models/Category.js";
import { User } from "../models/User.js";
import { Transaction } from "../models/Transaction.js";
import { CategoryItem } from "../models/CategoryItem.js";
import { normalizeName } from "../utils/normalizeName.js";
import { buildRecurring } from "../utils/recurring.js";
import { renameInItemGroups, setSharesItemsWith, sharesItemsWith } from "../utils/itemGroups.js";

/**
 * Name of a category the user can already see that collides with `name`
 * (case- and whitespace-insensitive, same type), or null. `excludeId` skips
 * the category being edited.
 */
async function findDuplicateCategory(
  userId: string,
  name: string,
  type: string,
  excludeId?: string
): Promise<string | null> {
  const user = await User.findById(userId);
  const hiddenIds = (user?.hiddenCategoryIds ?? []).map((id) => id.toString());
  const visible = await Category.find({
    $or: [{ userId: null }, { userId }],
    _id: { $nin: excludeId ? [...hiddenIds, excludeId] : hiddenIds },
    type,
  }).select("name");
  const key = normalizeName(name);
  return visible.find((c) => normalizeName(c.name) === key)?.name ?? null;
}

export async function getCategories(
  req: Request,
  res: Response
): Promise<void> {
  const user = await User.findById(req.userId);
  const hiddenIds = (user?.hiddenCategoryIds ?? []).map((id) => id.toString());
  const categoryOrder = (user?.categoryOrder ?? []).map((id) => id.toString());

  const categories = await Category.find({
    $or: [{ userId: null }, { userId: req.userId }],
    _id: { $nin: hiddenIds },
  });

  const sorted = [...categories].sort((a, b) => {
    const ai = categoryOrder.indexOf(a._id.toString());
    const bi = categoryOrder.indexOf(b._id.toString());
    if (ai === -1 && bi === -1) return a.name.localeCompare(b.name);
    if (ai === -1) return 1;
    if (bi === -1) return -1;
    return ai - bi;
  });

  // Each category says which others it shares items with (Breakfast ↔ Lunch ↔ Dinner).
  const withShares = sorted.map((c) => ({ ...c.toObject(), sharesItemsWith: user ? sharesItemsWith(user, c._id.toString()) : [] }));
  res.status(200).json({ success: true, categories: withShares });
}

export async function createCategory(
  req: Request,
  res: Response
): Promise<void> {
  const { name, type, icon } = req.body;

  const duplicate = await findDuplicateCategory(req.userId!, name, type);
  if (duplicate) {
    res.status(409).json({ success: false, message: `"${duplicate}" already exists.` });
    return;
  }

  const recurring = await buildRecurring(req.userId!, req.body.recurring);
  if ("error" in recurring) {
    res.status(400).json({ success: false, message: recurring.error });
    return;
  }

  const category = await Category.create({
    userId: req.userId,
    name,
    type,
    icon,
    recurring: recurring.change === "set" ? recurring.value : undefined,
    isSavings: type === "expense" && req.body.isSavings === true,
  });

  const owner = await User.findById(req.userId);
  if (owner) {
    owner.categoryOrder.push(category._id as mongoose.Types.ObjectId);
    if (Array.isArray(req.body.shareItemsWith)) setSharesItemsWith(owner, category._id.toString(), req.body.shareItemsWith);
    await owner.save();
  }

  res.status(201).json({ success: true, category: { ...category.toObject(), sharesItemsWith: owner ? sharesItemsWith(owner, category._id.toString()) : [] } });
}

export async function updateCategory(
  req: Request,
  res: Response
): Promise<void> {
  const { name, type, icon } = req.body;

  const category = await Category.findById(req.params.id);
  if (!category) {
    res.status(404).json({ success: false, message: "Category not found." });
    return;
  }

  // Only re-check when the name/type actually changes, so an icon-only edit
  // of a pre-existing near-duplicate isn't blocked.
  const renamed =
    normalizeName(name) !== normalizeName(category.name) || type !== category.type;
  const duplicate = renamed
    ? await findDuplicateCategory(req.userId!, name, type, category._id.toString())
    : null;
  if (duplicate) {
    res.status(409).json({ success: false, message: `"${duplicate}" already exists.` });
    return;
  }

  // A shared default category has no schedule of its own to keep.
  const recurring = await buildRecurring(
    req.userId!,
    req.body.recurring,
    category.userId === null ? null : category.recurring
  );
  if ("error" in recurring) {
    res.status(400).json({ success: false, message: recurring.error });
    return;
  }

  // Default category: clone as user's own and hide the original
  if (category.userId === null) {
    const user = await User.findById(req.userId);
    if (!user) {
      res.status(404).json({ success: false, message: "User not found." });
      return;
    }

    const newCat = await Category.create({
      userId: req.userId,
      name,
      type,
      icon,
      recurring: recurring.change === "set" ? recurring.value : undefined,
      isSavings: type === "expense" && req.body.isSavings === true,
    });

    const originalId = category._id as mongoose.Types.ObjectId;

    if (!user.hiddenCategoryIds.some((id) => id.toString() === originalId.toString())) {
      user.hiddenCategoryIds.push(originalId);
    }

    // Replace original's position in order with the new category
    const orderIdx = user.categoryOrder.findIndex(
      (id) => id.toString() === originalId.toString()
    );
    if (orderIdx !== -1) {
      (user.categoryOrder as mongoose.Types.ObjectId[])[orderIdx] =
        newCat._id as mongoose.Types.ObjectId;
    } else {
      user.categoryOrder.push(newCat._id as mongoose.Types.ObjectId);
    }

    renameInItemGroups(user, originalId.toString(), newCat._id.toString());
    if (Array.isArray(req.body.shareItemsWith)) setSharesItemsWith(user, newCat._id.toString(), req.body.shareItemsWith);
    await user.save();

    // Sub-category items follow the category to its user-owned clone.
    await CategoryItem.updateMany(
      { userId: req.userId, categoryId: originalId },
      { categoryId: newCat._id }
    );

    res.status(200).json({ success: true, category: { ...newCat.toObject(), sharesItemsWith: sharesItemsWith(user, newCat._id.toString()) } });
    return;
  }

  if (category.userId.toString() !== req.userId) {
    res.status(404).json({ success: false, message: "Category not found." });
    return;
  }

  category.name = name;
  category.type = type;
  category.icon = icon;
  // Left untouched when the request doesn't say; only an expense category can be savings.
  if (typeof req.body.isSavings === "boolean") category.isSavings = req.body.isSavings;
  if (type !== "expense") category.isSavings = false;
  if (recurring.change === "set") category.recurring = recurring.value;
  else if (recurring.change === "clear") category.set("recurring", undefined);
  await category.save();

  const owner = await User.findById(req.userId);
  if (owner && Array.isArray(req.body.shareItemsWith)) {
    setSharesItemsWith(owner, category._id.toString(), req.body.shareItemsWith);
    await owner.save();
  }
  res.status(200).json({ success: true, category: { ...category.toObject(), sharesItemsWith: owner ? sharesItemsWith(owner, category._id.toString()) : [] } });
}

export async function deleteCategory(
  req: Request,
  res: Response
): Promise<void> {
  const category = await Category.findById(req.params.id);
  if (!category) {
    res.status(404).json({ success: false, message: "Category not found." });
    return;
  }

  // Default category: add to user's hidden list instead of deleting
  if (category.userId === null) {
    const user = await User.findById(req.userId);
    if (!user) {
      res.status(404).json({ success: false, message: "User not found." });
      return;
    }

    const catId = category._id as mongoose.Types.ObjectId;

    if (!user.hiddenCategoryIds.some((id) => id.toString() === catId.toString())) {
      user.hiddenCategoryIds.push(catId);
    }

    user.categoryOrder = user.categoryOrder.filter(
      (id) => id.toString() !== catId.toString()
    ) as mongoose.Types.ObjectId[];
    setSharesItemsWith(user, catId.toString(), []);

    await user.save();
    res.status(200).json({ success: true, message: "Category removed." });
    return;
  }

  if (category.userId.toString() !== req.userId) {
    res.status(404).json({ success: false, message: "Category not found." });
    return;
  }

  const usageCount = await Transaction.countDocuments({
    userId: req.userId,
    categoryId: category._id,
  });
  if (usageCount > 0) {
    res.status(400).json({
      success: false,
      message: `Can't delete — ${usageCount} transaction${usageCount > 1 ? "s" : ""} use this category.`,
    });
    return;
  }

  await category.deleteOne();
  await CategoryItem.deleteMany({ userId: req.userId, categoryId: category._id });

  const owner = await User.findById(req.userId);
  if (owner) {
    owner.categoryOrder = owner.categoryOrder.filter((id) => id.toString() !== category._id.toString()) as mongoose.Types.ObjectId[];
    setSharesItemsWith(owner, category._id.toString(), []);
    await owner.save();
  }

  res.status(200).json({ success: true, message: "Category deleted." });
}

export async function reorderCategories(
  req: Request,
  res: Response
): Promise<void> {
  const { orderedIds }: { orderedIds: string[] } = req.body;

  const user = await User.findById(req.userId);
  if (!user) {
    res.status(404).json({ success: false, message: "User not found." });
    return;
  }

  const visibleCount = await Category.countDocuments({
    _id: { $in: orderedIds },
    $or: [{ userId: req.userId }, { userId: null }],
  });
  if (visibleCount !== new Set(orderedIds).size) {
    res.status(400).json({
      success: false,
      message: "One or more categories are invalid.",
    });
    return;
  }

  user.categoryOrder = orderedIds.map(
    (id: string) => new mongoose.Types.ObjectId(id)
  );
  await user.save();

  res.status(200).json({ success: true });
}

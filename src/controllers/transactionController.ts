import type { Request, Response } from "express";
import mongoose from "mongoose";
import { Transaction } from "../models/Transaction.js";
import { savingsCategoryIds } from "../utils/savings.js";
import { Account } from "../models/Account.js";
import { Category } from "../models/Category.js";
import { SharedExpense } from "../models/SharedExpense.js";
import { Friend } from "../models/Friend.js";
import { CategoryItem } from "../models/CategoryItem.js";
import { TagGroup } from "../models/TagGroup.js";

type ItemInput = {
  itemId?: string;
  name: string;
  quantity?: number;
  unit?: string;
  unitId?: string;
  baseQuantity?: number;
  amount: number;
  categoryId?: string;
  sharedWith?: string[];
};
type ChargeInput = { label: string; amount: number; categoryId?: string; bill?: boolean };

/**
 * Validate an itemised breakdown: the lines must add up to `amount`, item ids
 * must be this user's CategoryItems and sharedWith entries must be "user" or
 * this user's friends. Returns the cleaned arrays to store (undefined when the
 * transaction isn't itemised) or an error message.
 */
async function prepareItems(
  userId: string,
  amount: number,
  items: ItemInput[] | undefined,
  charges: ChargeInput[] | undefined
): Promise<
  | { error: string }
  | { items: ItemInput[] | undefined; charges: ChargeInput[] | undefined }
> {
  if (!items || items.length === 0) return { items: undefined, charges: undefined };

  const lines = [...items.map((i) => i.amount), ...(charges ?? []).map((c) => c.amount)];
  const sum = Math.round(lines.reduce((s, n) => s + n, 0) * 100) / 100;
  if (Math.abs(sum - amount) > 0.01) {
    return { error: `Items add up to ${sum}, not the total ${amount}.` };
  }

  const itemIds = [...new Set(items.map((i) => i.itemId).filter((id): id is string => !!id))];
  if (itemIds.length > 0) {
    const count = await CategoryItem.countDocuments({ _id: { $in: itemIds }, userId });
    if (count !== itemIds.length) return { error: "Item not found." };
  }

  const lineCategoryIds = [
    ...new Set(
      [...items.map((i) => i.categoryId), ...(charges ?? []).map((c) => c.categoryId)].filter((id): id is string => !!id)
    ),
  ];
  if (lineCategoryIds.length > 0) {
    const count = await Category.countDocuments({
      _id: { $in: lineCategoryIds },
      $or: [{ userId }, { userId: null }],
    });
    if (count !== lineCategoryIds.length) return { error: "Category not found." };
  }

  const friendIds = [
    ...new Set(items.flatMap((i) => i.sharedWith ?? []).filter((id) => id !== "user")),
  ];
  if (friendIds.length > 0) {
    const count = await Friend.countDocuments({ _id: { $in: friendIds }, userId });
    if (count !== friendIds.length) return { error: "Friend not found." };
  }

  return {
    items: items.map((i) => ({
      ...i,
      categoryId: i.categoryId || undefined,
      unit: i.unit?.trim().toLowerCase() || undefined,
      sharedWith: i.sharedWith?.length ? i.sharedWith : undefined,
    })),
    charges: charges?.length ? charges.map((c) => ({ ...c, categoryId: c.bill ? undefined : c.categoryId || undefined, bill: c.bill || undefined })) : undefined,
  };
}

/**
 * Validate that accountId / toAccountId / categoryId (whichever are present)
 * belong to this user before they're used to move a balance or get stored.
 * Without this, any authenticated user could pass another user's account or
 * category id and mutate/reference data outside their own account.
 */
async function validateOwnedRefs(
  userId: string,
  refs: { accountId?: string; toAccountId?: string; categoryId?: string }
): Promise<string | null> {
  const { accountId, toAccountId, categoryId } = refs;

  const accountIds = [accountId, toAccountId].filter(
    (id): id is string => !!id
  );
  if (accountIds.length > 0) {
    const count = await Account.countDocuments({
      _id: { $in: accountIds },
      userId,
    });
    if (count !== new Set(accountIds).size) return "Account not found.";
  }

  if (categoryId) {
    const category = await Category.findOne({
      _id: categoryId,
      $or: [{ userId }, { userId: null }], // null = shared default category
    });
    if (!category) return "Category not found.";
  }

  return null;
}

async function applyBalanceEffect(
  type: string,
  amount: number,
  accountId: string | undefined,
  toAccountId: string | undefined,
  session: mongoose.ClientSession,
  reverse = false
): Promise<void> {
  // Skip balance update when no account (friend-paid debt transactions)
  if (!accountId) return;

  const sign = reverse ? -1 : 1;

  if (type === "income") {
    await Account.updateOne(
      { _id: accountId },
      { $inc: { balance: sign * amount } },
      { session }
    );
  } else if (type === "expense") {
    await Account.updateOne(
      { _id: accountId },
      { $inc: { balance: sign * -amount } },
      { session }
    );
  } else if (type === "transfer") {
    await Account.updateOne(
      { _id: accountId },
      { $inc: { balance: sign * -amount } },
      { session }
    );
    await Account.updateOne(
      { _id: toAccountId },
      { $inc: { balance: sign * amount } },
      { session }
    );
  }
}

export async function createTransaction(
  req: Request,
  res: Response
): Promise<void> {
  const {
    type,
    amount,
    categoryId,
    accountId,
    toAccountId,
    note,
    merchant,
    date,
    paidByFriendId,
    receivedFromFriendId,
    passedToFriendId,
    passedFrom,
    splits,
    items,
    charges,
  } = req.body;

  // If friend paid, validate the friend exists
  if (paidByFriendId) {
    const friend = await Friend.findOne({
      _id: paidByFriendId,
      userId: req.userId,
    });
    if (!friend) {
      res.status(400).json({ success: false, message: "Friend not found." });
      return;
    }
  }

  if (receivedFromFriendId) {
    const friend = await Friend.findOne({
      _id: receivedFromFriendId,
      userId: req.userId,
    });
    if (!friend) {
      res.status(400).json({ success: false, message: "Friend not found." });
      return;
    }
  }

  if (passedToFriendId) {
    const friend = await Friend.findOne({ _id: passedToFriendId, userId: req.userId });
    if (!friend) {
      res.status(400).json({ success: false, message: "Friend not found." });
      return;
    }
  }

  const refError = await validateOwnedRefs(req.userId!, {
    accountId,
    toAccountId,
    categoryId,
  });
  if (refError) {
    res.status(400).json({ success: false, message: refError });
    return;
  }

  const itemized = await prepareItems(req.userId!, amount, items, charges);
  if ("error" in itemized) {
    res.status(400).json({ success: false, message: itemized.error });
    return;
  }

  const session = await mongoose.startSession();
  try {
    let transaction: InstanceType<typeof Transaction> | null = null;

    // When the expense is split, only the user's own share counts toward
    // their budget. splits hold the friends' amounts; the remainder is the
    // user's share of the full `amount`.
    let personalShare: number | undefined;
    if (splits && splits.length > 0) {
      const splitTotal = splits.reduce(
        (sum: number, s: { amount: number }) => sum + s.amount,
        0
      );
      if (splitTotal > amount) {
        res.status(400).json({
          success: false,
          message: "Split amounts exceed total amount.",
        });
        return;
      }
      personalShare = Math.round((amount - splitTotal) * 100) / 100;
    }

    await session.withTransaction(async () => {
      // Only update account balance if user paid (accountId present).
      // Use || undefined so an empty string from the client is treated as absent.
      const effectiveAccountId = paidByFriendId ? undefined : (accountId || undefined);
      await applyBalanceEffect(
        type,
        amount,
        effectiveAccountId,
        toAccountId || undefined,
        session
      );

      const docs = await Transaction.create(
        [
          {
            userId: req.userId,
            type,
            amount,
            personalShare,
            categoryId: categoryId || undefined,
            accountId: effectiveAccountId,
            toAccountId: toAccountId || undefined,
            paidByFriendId: paidByFriendId || undefined,
            receivedFromFriendId: receivedFromFriendId || undefined,
            passedToFriendId: passedToFriendId || undefined,
            passedFrom: passedFrom || undefined,
            items: itemized.items,
            charges: itemized.charges,
            note: note ?? undefined,
            merchant: merchant || undefined,
            date: new Date(date),
          },
        ],
        { session }
      );
      transaction = docs[0];

      // Auto-create SharedExpense when a friend paid OR when splits exist.
      // A friend paying with no other participants still creates a record so
      // the debt (user owes friend the full amount) is tracked in the balance.
      if (paidByFriendId || (splits && splits.length > 0)) {
        await SharedExpense.create(
          [
            {
              userId: req.userId,
              transactionId: transaction._id,
              description: note || "Shared expense",
              totalAmount: amount,
              paidBy: paidByFriendId || "user",
              date: new Date(date),
              splits: splits || [],
              isSettlement: false,
            },
          ],
          { session }
        );
      }

      // Income tagged with a friend is money they sent directly — treat it
      // like a Settle Up "received": it cancels what the friend owes (or, if
      // they didn't owe anything, flips the balance so the user now owes
      // them), so it shows up in the friend's balance/history same as a
      // settlement would.
      if (type === "income" && receivedFromFriendId) {
        await SharedExpense.create(
          [
            {
              userId: req.userId,
              transactionId: transaction._id,
              description: note || "Money received",
              totalAmount: amount,
              paidBy: "user",
              date: new Date(date),
              splits: [{ friendId: receivedFromFriendId, amount }],
              isSettlement: true,
              settlementMethod: "received",
            },
          ],
          { session }
        );
      }
    });

    const populated = await Transaction.findById(transaction!._id)
      .populate("categoryId", "name icon")
      .populate("accountId", "name")
      .populate("toAccountId", "name type")
      .populate("paidByFriendId", "name")
      .populate("receivedFromFriendId", "name")
      .populate("passedToFriendId", "name")
      .populate("tagId", "name month");

    // Attach the linked split so the freshly-created transaction the client
    // stores carries the same shape as the list/single/update responses.
    // Without this, editing a just-created split transaction prefills "Split: No"
    // and a subsequent save drops the SharedExpense (data loss).
    const split = await SharedExpense.findOne({
      transactionId: transaction!._id,
      isSettlement: false,
    })
      .select("paidBy splits")
      .populate("splits.friendId", "name");

    res.status(201).json({
      success: true,
      transaction: { ...populated!.toObject(), split: split ?? null },
    });
  } finally {
    await session.endSession();
  }
}

/**
 * Same filter-building rules getTransactions uses (userId, type, category,
 * account, date range) — shared with getTransactionsSummary so the summary
 * total always matches exactly what the paginated list is scoped to.
 */
async function buildTransactionFilter(
  req: Request
): Promise<Record<string, unknown>> {
  const { dateFrom, dateTo, type, categoryId, accountId, search, tagId } = req.query;

  const filter: Record<string, unknown> = { userId: req.userId };

  if (type) filter.type = type;
  // A bill can span categories: match the transaction's own category or any
  // line item filed under it.
  const and: Record<string, unknown>[] = [];
  if (categoryId) and.push({ $or: [{ categoryId }, { "items.categoryId": categoryId }] });
  if (accountId) filter.accountId = accountId;
  if (typeof tagId === "string" && mongoose.isValidObjectId(tagId)) {
    filter.tagId = new mongoose.Types.ObjectId(tagId);
  }

  if (dateFrom || dateTo) {
    const dateFilter: Record<string, Date> = {};
    if (dateFrom) dateFilter.$gte = new Date(dateFrom as string);
    if (dateTo) dateFilter.$lte = new Date(dateTo as string);
    filter.date = dateFilter;
  }

  // Free-text search across note, item names, category name and amount. It's ANDed with
  // the date window above, so it only ever searches the month currently in
  // view — the client always passes the viewed month's dateFrom/dateTo.
  const term = typeof search === "string" ? search.trim() : "";
  if (term) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rx = new RegExp(escaped, "i");

    // A transaction stores only a categoryId ref, so "by category" means
    // matching the category's name — resolve matching ids for this user first.
    const matchingCategories = await Category.find({
      userId: req.userId,
      name: rx,
    }).select("_id");

    const or: Record<string, unknown>[] = [{ note: rx }, { merchant: rx }, { "items.name": rx }];
    const matchingTags = await TagGroup.find({ userId: req.userId, name: rx }).select("_id");
    if (matchingTags.length) or.push({ tagId: { $in: matchingTags.map((t) => t._id) } });
    if (matchingCategories.length) {
      const ids = matchingCategories.map((c) => c._id);
      or.push({ categoryId: { $in: ids } }, { "items.categoryId": { $in: ids } });
    }
    // "Contains" match on the amount's digits (e.g. "50" hits 50, 500, 1500).
    if (/\d/.test(term)) {
      or.push({
        $expr: {
          $regexMatch: {
            input: { $toString: "$amount" },
            regex: escaped,
            options: "i",
          },
        },
      });
    }

    and.push({ $or: or });
  }

  if (and.length > 0) filter.$and = and;

  return filter;
}

/**
 * For fund transfers with a friend, who the money went to / came from. The
 * Transaction itself doesn't store the friend; the linked SharedExpense does.
 */
async function transferFriendsByTx(
  txIds: mongoose.Types.ObjectId[]
): Promise<Map<string, { _id: unknown; name: string; direction: "sent" | "received"; repayment: boolean }>> {
  const links = await SharedExpense.find({
    transactionId: { $in: txIds },
    isTransfer: true,
  })
    .select("transactionId settlementMethod splits repaysTransferId")
    .populate("splits.friendId", "name");

  const map = new Map<string, { _id: unknown; name: string; direction: "sent" | "received"; repayment: boolean }>();
  for (const l of links) {
    const friend = l.splits[0]?.friendId as unknown as { _id: unknown; name: string } | undefined;
    if (!friend || !l.transactionId) continue;
    map.set(l.transactionId.toString(), {
      _id: friend._id,
      name: friend.name,
      direction: l.settlementMethod === "paid" ? "sent" : "received",
      // Pays back an earlier loan, rather than starting one.
      repayment: !!l.repaysTransferId,
    });
  }
  return map;
}

export async function getTransactions(
  req: Request,
  res: Response
): Promise<void> {
  const { page: pageStr, limit: limitStr } = req.query;

  const page = Math.max(1, parseInt(pageStr as string, 10) || 1);
  const limit = Math.max(1, Math.min(100, parseInt(limitStr as string, 10) || 20));

  const filter = await buildTransactionFilter(req);

  const [transactions, total] = await Promise.all([
    Transaction.find(filter)
      .sort({ date: -1, createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate("categoryId", "name icon")
      .populate("accountId", "name")
      .populate("toAccountId", "name type")
      .populate("paidByFriendId", "name")
      .populate("receivedFromFriendId", "name")
      .populate("passedToFriendId", "name")
      .populate("tagId", "name month"),
    Transaction.countDocuments(filter),
  ]);

  // Attach split details (friends + amounts) for any split transactions on
  // this page, so the edit form can be prefilled without a second round-trip.
  const splits = await SharedExpense.find({
    transactionId: { $in: transactions.map((t) => t._id) },
    isSettlement: false,
  })
    .select("transactionId paidBy splits")
    .populate("splits.friendId", "name");

  const splitByTxId = new Map(
    splits.map((s) => [s.transactionId!.toString(), s])
  );

  const transferFriends = await transferFriendsByTx(transactions.map((t) => t._id as mongoose.Types.ObjectId));

  const transactionsWithSplit = transactions.map((t) => ({
    ...t.toObject(),
    split: splitByTxId.get(t._id!.toString()) ?? null,
    transferFriend: transferFriends.get(t._id!.toString()) ?? null,
  }));

  res.status(200).json({
    success: true,
    transactions: transactionsWithSplit,
    pagination: {
      page,
      limit,
      total,
      pages: Math.ceil(total / limit),
    },
  });
}

/**
 * Income/expense totals for the same filter getTransactions uses — computed
 * once server-side across ALL matching documents, not just the page(s) the
 * client happens to have loaded via infinite scroll. Clean-up adjustment
 * entries (isAdjustment) are excluded, matching the dashboard summary's rule.
 */
/**
 * "Where from?" suggestions: the user's merchants, best match first.
 * Only the same kind of transaction counts (income vs expense). A merchant
 * scores higher the more of its transactions share the chosen category (3 each);
 * every use counts 1, so frequent places still rise. The account plays no part:
 * the same shop is paid from different accounts. `q` narrows to names containing it.
 */
export async function getMerchantSuggestions(req: Request, res: Response): Promise<void> {
  const { type, categoryId, q } = req.query;
  const userId = new mongoose.Types.ObjectId(req.userId);

  const match: Record<string, unknown> = {
    userId,
    merchant: { $exists: true, $nin: [null, ""] },
    isAdjustment: { $ne: true },
  };
  if (type === "income" || type === "expense") match.type = type;
  const term = typeof q === "string" ? q.trim() : "";
  if (term) match.merchant = { $regex: term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };

  const catId =
    typeof categoryId === "string" && mongoose.isValidObjectId(categoryId)
      ? new mongoose.Types.ObjectId(categoryId)
      : null;

  const rows = await Transaction.aggregate([
    { $match: match },
    {
      $addFields: {
        _key: { $toLower: "$merchant" },
        _catHit: catId
          ? { $cond: [{ $or: [{ $eq: ["$categoryId", catId] }, { $in: [catId, { $ifNull: ["$items.categoryId", []] }] }] }, 1, 0] }
          : 0,
      },
    },
    { $sort: { date: -1 } },
    {
      $group: {
        _id: "$_key",
        name: { $first: "$merchant" },
        count: { $sum: 1 },
        cat: { $sum: "$_catHit" },
        last: { $max: "$date" },
      },
    },
    { $addFields: { score: { $add: [{ $multiply: ["$cat", 3] }, "$count"] } } },
    { $sort: { score: -1, last: -1 } },
    { $limit: 8 },
    { $project: { _id: 0, name: 1, count: 1 } },
  ]);

  res.status(200).json({ success: true, merchants: rows });
}

export async function getTransactionsSummary(
  req: Request,
  res: Response
): Promise<void> {
  const filter = await buildTransactionFilter(req);
  filter.type = filter.type
    ? filter.type
    : { $in: ["income", "expense"] };
  filter.isAdjustment = { $ne: true };

  // aggregate() doesn't cast like find() does: without this the string userId
  // (and category/account ids) never match and every total comes back 0.
  const match = Transaction.find(filter).cast(Transaction);

  const saving = await savingsCategoryIds(req.userId!);
  const result = await Transaction.aggregate([
    { $match: match },
    {
      $group: {
        // Expenses in a "Counts as savings" category (Sent home) are their own bucket.
        _id: {
          $cond: [
            { $and: [{ $eq: ["$type", "expense"] }, { $in: ["$categoryId", saving] }] },
            "saved",
            "$type",
          ],
        },
        // Full bill amounts, matching the rows in the list. (Budgets and category
        // reports use personalShare; these Records totals deliberately do not.)
        total: { $sum: "$amount" },
      },
    },
  ]);

  let totalIncome = 0;
  let totalExpense = 0;
  let totalSaved = 0;
  for (const item of result) {
    if (item._id === "income") totalIncome = item.total;
    if (item._id === "expense") totalExpense = item.total;
    if (item._id === "saved") totalSaved = item.total;
  }

  res.status(200).json({
    success: true,
    // Net is still what came in minus everything that went out, savings included.
    summary: { totalIncome, totalExpense, totalSaved, net: totalIncome - totalExpense - totalSaved },
  });
}

export async function getTransaction(
  req: Request,
  res: Response
): Promise<void> {
  const transaction = await Transaction.findOne({
    _id: req.params.id,
    userId: req.userId,
  })
    .populate("categoryId", "name icon")
    .populate("accountId", "name")
    .populate("toAccountId", "name type")
    .populate("paidByFriendId", "name")
      .populate("receivedFromFriendId", "name")
      .populate("passedToFriendId", "name")
      .populate("tagId", "name month");

  if (!transaction) {
    res
      .status(404)
      .json({ success: false, message: "Transaction not found." });
    return;
  }

  const split = await SharedExpense.findOne({
    transactionId: transaction._id,
    isSettlement: false,
  })
    .select("paidBy splits")
    .populate("splits.friendId", "name");

  const transferFriend = (await transferFriendsByTx([transaction._id as mongoose.Types.ObjectId])).get(
    transaction._id!.toString()
  );

  res.status(200).json({
    success: true,
    transaction: {
      ...transaction.toObject(),
      split: split ?? null,
      transferFriend: transferFriend ?? null,
    },
  });
}

export async function updateTransaction(
  req: Request,
  res: Response
): Promise<void> {
  const {
    type,
    amount,
    categoryId,
    accountId,
    toAccountId,
    note,
    merchant,
    date,
    paidByFriendId,
    receivedFromFriendId,
    passedToFriendId,
    passedFrom,
    splits,
    items,
    charges,
  } = req.body;

  const existing = await Transaction.findOne({
    _id: req.params.id,
    userId: req.userId,
  });

  if (!existing) {
    res
      .status(404)
      .json({ success: false, message: "Transaction not found." });
    return;
  }

  // A friend transfer is edited from the friend's page: its SharedExpense and
  // repayment links would fall out of step with an edit made here.
  if (await SharedExpense.exists({ transactionId: existing._id, isTransfer: true })) {
    res.status(400).json({
      success: false,
      message: "This is a friend transfer. Delete it from the friend's page and add it again to change it.",
    });
    return;
  }

  // If friend paid, validate the friend exists
  if (paidByFriendId) {
    const friend = await Friend.findOne({
      _id: paidByFriendId,
      userId: req.userId,
    });
    if (!friend) {
      res.status(400).json({ success: false, message: "Friend not found." });
      return;
    }
  }

  if (receivedFromFriendId) {
    const friend = await Friend.findOne({
      _id: receivedFromFriendId,
      userId: req.userId,
    });
    if (!friend) {
      res.status(400).json({ success: false, message: "Friend not found." });
      return;
    }
  }

  if (passedToFriendId) {
    const friend = await Friend.findOne({ _id: passedToFriendId, userId: req.userId });
    if (!friend) {
      res.status(400).json({ success: false, message: "Friend not found." });
      return;
    }
  }

  const refError = await validateOwnedRefs(req.userId!, {
    accountId,
    toAccountId,
    categoryId,
  });
  if (refError) {
    res.status(400).json({ success: false, message: refError });
    return;
  }

  const itemized = await prepareItems(req.userId!, amount, items, charges);
  if ("error" in itemized) {
    res.status(400).json({ success: false, message: itemized.error });
    return;
  }

  // When split, only the user's own share counts toward the budget.
  let personalShare: number | undefined;
  if (splits && splits.length > 0) {
    const splitTotal = splits.reduce(
      (sum: number, s: { amount: number }) => sum + s.amount,
      0
    );
    if (splitTotal > amount) {
      res.status(400).json({
        success: false,
        message: "Split amounts exceed total amount.",
      });
      return;
    }
    personalShare = Math.round((amount - splitTotal) * 100) / 100;
  }

  // No account moves when a friend paid.
  // Use || undefined so an empty string from the client is treated as absent.
  const effectiveAccountId = paidByFriendId ? undefined : (accountId || undefined);

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      // Reverse old balance effect
      await applyBalanceEffect(
        existing.type,
        existing.amount,
        existing.accountId?.toString(),
        existing.toAccountId?.toString(),
        session,
        true
      );

      // Apply new balance effect
      await applyBalanceEffect(
        type,
        amount,
        effectiveAccountId,
        toAccountId || undefined,
        session
      );

      // Update the transaction document
      existing.type = type;
      existing.amount = amount;
      existing.personalShare = personalShare; // undefined clears it when not split
      existing.categoryId = categoryId || undefined;
      existing.accountId = effectiveAccountId;
      existing.toAccountId = toAccountId || undefined;
      existing.paidByFriendId = paidByFriendId || undefined;
      existing.receivedFromFriendId = receivedFromFriendId || undefined;
      // Sent only by the Passing on panel; an ordinary edit leaves them alone.
      if (passedToFriendId !== undefined) existing.passedToFriendId = passedToFriendId || undefined;
      if (passedFrom !== undefined) existing.passedFrom = passedFrom || undefined;
      existing.set("items", itemized.items); // undefined clears it
      existing.set("charges", itemized.charges);
      existing.note = note ?? undefined;
      existing.merchant = merchant || undefined;
      existing.date = new Date(date);
      await existing.save({ session });

      // Keep the linked SharedExpense in sync with the edited split
      const existingSplit = await SharedExpense.findOne({
        transactionId: existing._id,
        isSettlement: false,
      }).session(session);

      if (paidByFriendId || (splits && splits.length > 0)) {
        if (existingSplit) {
          existingSplit.description = note || "Shared expense";
          existingSplit.totalAmount = amount;
          existingSplit.paidBy = paidByFriendId || "user";
          existingSplit.date = new Date(date);
          existingSplit.splits = splits || [];
          await existingSplit.save({ session });
        } else {
          await SharedExpense.create(
            [
              {
                userId: req.userId,
                transactionId: existing._id,
                description: note || "Shared expense",
                totalAmount: amount,
                paidBy: paidByFriendId || "user",
                date: new Date(date),
                splits: splits || [],
                isSettlement: false,
              },
            ],
            { session }
          );
        }
      } else if (existingSplit) {
        // Split was removed on edit — drop the now-orphaned record
        await SharedExpense.deleteOne(
          { _id: existingSplit._id },
          { session }
        );
      }

      // Keep the linked "received from friend" settlement in sync too.
      const existingReceivedLink = await SharedExpense.findOne({
        transactionId: existing._id,
        isSettlement: true,
      }).session(session);

      if (type === "income" && receivedFromFriendId) {
        if (existingReceivedLink) {
          existingReceivedLink.description = note || "Money received";
          existingReceivedLink.totalAmount = amount;
          existingReceivedLink.date = new Date(date);
          existingReceivedLink.splits = [{ friendId: receivedFromFriendId, amount }];
          await existingReceivedLink.save({ session });
        } else {
          await SharedExpense.create(
            [
              {
                userId: req.userId,
                transactionId: existing._id,
                description: note || "Money received",
                totalAmount: amount,
                paidBy: "user",
                date: new Date(date),
                splits: [{ friendId: receivedFromFriendId, amount }],
                isSettlement: true,
                settlementMethod: "received",
              },
            ],
            { session }
          );
        }
      } else if (existingReceivedLink) {
        // Friend tag was removed on edit — drop the now-orphaned settlement
        await SharedExpense.deleteOne(
          { _id: existingReceivedLink._id },
          { session }
        );
      }
    });

    const populated = await Transaction.findById(existing._id)
      .populate("categoryId", "name icon")
      .populate("accountId", "name")
      .populate("toAccountId", "name type")
      .populate("paidByFriendId", "name")
      .populate("receivedFromFriendId", "name")
      .populate("passedToFriendId", "name")
      .populate("tagId", "name month");

    const split = await SharedExpense.findOne({
      transactionId: existing._id,
      isSettlement: false,
    })
      .select("paidBy splits")
      .populate("splits.friendId", "name");

    res.status(200).json({
      success: true,
      transaction: { ...populated!.toObject(), split: split ?? null },
    });
  } finally {
    await session.endSession();
  }
}

/**
 * Reconcile account balances to reality ("Clean up · new journey"). For each
 * account the user enters its true current balance; we book a single adjustment
 * transaction for the difference (income if the real balance is higher, expense
 * if lower) and move the account to match. Adjustments are flagged so reports
 * ignore them, but they still appear in history for an honest paper trail.
 */
export async function cleanupAccounts(
  req: Request,
  res: Response
): Promise<void> {
  const { balances }: { balances: { accountId: string; newBalance: number }[] } =
    req.body;

  const accountIds = balances.map((b) => b.accountId);
  if (new Set(accountIds).size !== accountIds.length) {
    res.status(400).json({
      success: false,
      message: "Duplicate accountId in balances.",
    });
    return;
  }

  const accounts = await Account.find({
    _id: { $in: accountIds },
    userId: req.userId,
  });
  if (accounts.length !== accountIds.length) {
    res
      .status(404)
      .json({ success: false, message: "One or more accounts not found." });
    return;
  }
  const byId = new Map(accounts.map((a) => [a._id!.toString(), a]));

  const now = new Date();
  const created: InstanceType<typeof Transaction>[] = [];

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      for (const { accountId, newBalance } of balances) {
        const account = byId.get(accountId)!;
        const delta = Math.round((newBalance - account.balance) * 100) / 100;
        if (Math.abs(delta) < 0.005) continue; // already correct

        const docs = await Transaction.create(
          [
            {
              userId: req.userId,
              type: delta > 0 ? "income" : "expense",
              amount: Math.abs(delta),
              accountId,
              isAdjustment: true,
              note: "Clean up · new journey",
              date: now,
            },
          ],
          { session }
        );
        await Account.updateOne(
          { _id: accountId },
          { $inc: { balance: delta } },
          { session }
        );
        created.push(docs[0]);
      }
    });
  } finally {
    await session.endSession();
  }

  res.status(200).json({
    success: true,
    count: created.length,
    transactions: created,
  });
}

export async function deleteTransaction(
  req: Request,
  res: Response
): Promise<void> {
  const existing = await Transaction.findOne({
    _id: req.params.id,
    userId: req.userId,
  });

  if (!existing) {
    res
      .status(404)
      .json({ success: false, message: "Transaction not found." });
    return;
  }

  // Deleting a transfer's transaction removes the transfer with it; repayments
  // linked to it would be left pointing at nothing.
  const linkedTransfer = await SharedExpense.findOne({
    transactionId: existing._id,
    isTransfer: true,
  }).select("_id");
  if (
    linkedTransfer &&
    (await SharedExpense.exists({ repaysTransferId: linkedTransfer._id }))
  ) {
    res.status(400).json({
      success: false,
      message: "Delete this transfer's repayments first.",
    });
    return;
  }

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      // Reverse the balance effect
      await applyBalanceEffect(
        existing.type,
        existing.amount,
        existing.accountId?.toString(),
        existing.toAccountId?.toString(),
        session,
        true
      );

      await Transaction.deleteOne({ _id: existing._id }, { session });

      // Remove the linked split or "received from friend" settlement, if
      // any, so it doesn't orphan (a transaction only ever links to one).
      await SharedExpense.deleteOne(
        { transactionId: existing._id },
        { session }
      );
    });

    res
      .status(200)
      .json({ success: true, message: "Transaction deleted successfully." });
  } finally {
    await session.endSession();
  }
}

/**
 * Put a transaction in a tag group, or take it out. Works on every type,
 * transfers included (their other fields can't be edited), and moves no money.
 *
 * Send `tagId` to join an existing group, or `name` to find-or-create the group
 * for that name in `month` (default: the month of the entry's own date). An
 * empty body clears the tag.
 */
export async function setTransactionTag(
  req: Request,
  res: Response
): Promise<void> {
  const { tagId, name, month }: { tagId?: string; name?: string; month?: string } = req.body;

  const existing = await Transaction.findOne({
    _id: req.params.id,
    userId: req.userId,
  });
  if (!existing) {
    res
      .status(404)
      .json({ success: false, message: "Transaction not found." });
    return;
  }

  let group: InstanceType<typeof TagGroup> | null = null;
  const cleanName = (name ?? "").trim().replace(/\s+/g, " ");

  if (tagId) {
    group = await TagGroup.findOne({ _id: tagId, userId: req.userId });
    if (!group) {
      res.status(404).json({ success: false, message: "Tag not found." });
      return;
    }
  } else if (cleanName) {
    const d = existing.date;
    const key =
      month ??
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    const normalizedName = cleanName.toLowerCase();
    group =
      (await TagGroup.findOne({ userId: req.userId, normalizedName, month: key })) ??
      (await TagGroup.create({
        userId: req.userId,
        name: cleanName,
        normalizedName,
        month: key,
      }));
  }

  existing.set("tagId", group?._id);
  await existing.save();

  res.status(200).json({
    success: true,
    tag: group ? { _id: group._id, name: group.name, month: group.month } : null,
  });
}

/**
 * Every tag group with what went through it: `out` = expenses, `in` = income.
 * Moves between the user's own accounts (ICICI → Cash for the rent) are left
 * out: the money only changed pockets, and counting them would add the rent
 * twice once the Cash payment is recorded. Clean-up adjustments are ignored.
 * Also feeds the picker on the detail panel.
 */
export async function getTags(req: Request, res: Response): Promise<void> {
  const rows = await Transaction.aggregate([
    {
      $match: {
        userId: new mongoose.Types.ObjectId(req.userId),
        tagId: { $exists: true, $ne: null },
        isAdjustment: { $ne: true },
      },
    },
    {
      $group: {
        _id: "$tagId",
        count: { $sum: 1 },
        out: {
          $sum: { $cond: [{ $eq: ["$type", "expense"] }, "$amount", 0] },
        },
        in: { $sum: { $cond: [{ $eq: ["$type", "income"] }, "$amount", 0] } },
        last: { $max: "$date" },
      },
    },
    { $lookup: { from: "taggroups", localField: "_id", foreignField: "_id", as: "g" } },
    { $unwind: "$g" },
    {
      $project: {
        _id: 1,
        name: "$g.name",
        month: "$g.month",
        count: 1,
        out: 1,
        in: 1,
        last: 1,
      },
    },
    { $sort: { month: -1, name: 1 } },
  ]);

  res.status(200).json({ success: true, tags: rows });
}

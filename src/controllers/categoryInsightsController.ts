import type { Request, Response } from "express";
import mongoose from "mongoose";
import { Category } from "../models/Category.js";
import { CategoryItem } from "../models/CategoryItem.js";
import { UnitGroup } from "../models/UnitGroup.js";
import { Transaction } from "../models/Transaction.js";

const MONTHS_SHOWN = 6;
const round2 = (n: number) => Math.round(n * 100) / 100;
// ₹ per gram is a small number (0.053): keep enough digits for per-kg maths on the client.
const roundRate = (n: number | null) => (n === null ? null : Math.round(n * 1e5) / 1e5);
const DAY = 86_400_000;
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const monthKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
const shiftMonth = (key: string, by: number) => {
  const [y, m] = key.split("-").map(Number);
  return monthKey(new Date(y, m - 1 + by, 1));
};

/** One purchase of a "thing" in the category: an item line, or a whole entry with no items. */
interface Buy {
  key: string;
  name: string;
  itemId?: string;
  month: string;
  date: Date;
  amount: number;
  /** Quantity in the unit group's base unit, for ₹-per-unit comparisons. */
  base?: number;
  recurring: boolean;
}

/**
 * GET /categories/:id/insights?month=YYYY-MM
 *
 * What a category looked like in a month next to the months before it: the
 * monthly totals (last six), what changed per item or merchant, what's new
 * (never bought before), what was skipped, what repeats, and unit-price moves.
 * Amounts are full bill amounts, like Records; `yours` is the user's share.
 */
export async function getCategoryInsights(req: Request, res: Response): Promise<void> {
  const id = String(req.params.id);
  if (!mongoose.isValidObjectId(id)) {
    res.status(404).json({ success: false, message: "Category not found." });
    return;
  }
  const category = await Category.findOne({ _id: id, $or: [{ userId: null }, { userId: req.userId }] }).lean();
  if (!category) {
    res.status(404).json({ success: false, message: "Category not found." });
    return;
  }
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? String(req.query.month) : monthKey(new Date());
  const [y, m] = month.split("-").map(Number);
  const end = new Date(y, m, 1);
  const catId = new mongoose.Types.ObjectId(id);
  const isCat = (v?: mongoose.Types.ObjectId | null) => !!v && v.equals(catId);

  // Every entry that touches the category up to the end of the month (all time, for "first bought").
  const txs = await Transaction.find({
    userId: req.userId,
    type: category.type,
    isAdjustment: { $ne: true },
    date: { $lt: end },
    $or: [{ categoryId: catId }, { "items.categoryId": catId }, { "charges.categoryId": catId }],
  })
    .select("amount personalShare categoryId items charges merchant note date recurringKey")
    .lean();

  const items = await CategoryItem.find({ userId: req.userId, categoryId: catId }).lean();
  const itemById = new Map(items.map((i) => [String(i._id), i]));
  // Base unit name per unit group (the unit with factor 1: g, ml, pcs).
  const groups = await UnitGroup.find({ userId: req.userId }).lean();
  const baseUnit = new Map(groups.map((g) => [String(g._id), g.units.find((u) => u.factor === 1)?.name ?? ""]));

  const buys: Buy[] = [];
  const totals = new Map<string, { total: number; yours: number; count: number }>();
  for (const t of txs) {
    const mk = monthKey(t.date);
    const share = t.amount > 0 && t.personalShare !== undefined && t.personalShare !== null ? t.personalShare / t.amount : 1;
    let part = 0;
    if (t.items?.length) {
      for (const it of t.items) {
        if (!isCat(it.categoryId ?? t.categoryId)) continue;
        part += it.amount;
        const itemId = it.itemId ? String(it.itemId) : undefined;
        const catalog = itemId ? itemById.get(itemId) : undefined;
        buys.push({
          key: itemId ? `i:${itemId}` : `n:${it.name.trim().toLowerCase()}`,
          name: catalog?.name ?? it.name,
          itemId,
          month: mk, date: t.date, amount: it.amount,
          base: it.baseQuantity || undefined,
          recurring: !!t.recurringKey || !!catalog?.recurring,
        });
      }
      for (const c of t.charges ?? []) if (isCat(c.bill ? t.categoryId : c.categoryId ?? t.categoryId)) part += c.amount;
    } else if (isCat(t.categoryId)) {
      part = t.amount;
      const label = (t.merchant || t.note || "").trim().split("\n")[0];
      buys.push({
        key: label ? `m:${label.toLowerCase()}` : "m:",
        name: label || "No name",
        month: mk, date: t.date, amount: t.amount,
        recurring: !!t.recurringKey,
      });
    }
    if (part === 0) continue;
    const tot = totals.get(mk) ?? { total: 0, yours: 0, count: 0 };
    tot.total += part; tot.yours += part * share; tot.count += 1;
    totals.set(mk, tot);
  }

  const months = Array.from({ length: MONTHS_SHOWN }, (_, i) => shiftMonth(month, i - MONTHS_SHOWN + 1)).map((k) => {
    const t = totals.get(k);
    return { month: k, total: round2(t?.total ?? 0), yours: round2(t?.yours ?? 0), count: t?.count ?? 0 };
  });
  const prev = shiftMonth(month, -1);
  // Average of the three months before this one that had any spend (a quiet month isn't a baseline).
  const before = months.slice(0, -1).slice(-3).filter((x) => x.total > 0);
  const average = before.length ? round2(before.reduce((s, x) => s + x.total, 0) / before.length) : null;

  // Per thing: this month, last month, how often, first and last buy, unit price then and now.
  const byKey = new Map<string, Buy[]>();
  for (const b of buys) byKey.set(b.key, [...(byKey.get(b.key) ?? []), b]);
  const recentMonths = new Set([0, 1, 2, 3].map((i) => shiftMonth(month, -i)));
  const things = [...byKey.values()].map((list) => {
    list.sort((a, b) => +a.date - +b.date);
    const sumIn = (k: string) => round2(list.filter((b) => b.month === k).reduce((s, b) => s + b.amount, 0));
    const thisMonth = sumIn(month);
    const lastMonth = sumIn(prev);
    const first = list[0];
    const earlier = list.filter((b) => b.month < month);
    const seenIn = new Set(list.map((b) => b.month));
    const monthsOfLastFour = [...recentMonths].filter((k) => seenIn.has(k)).length;
    const status =
      thisMonth > 0 && earlier.length === 0 ? "new"
      : thisMonth > 0 && lastMonth === 0 ? "back"
      : thisMonth === 0 && lastMonth > 0 ? "skipped"
      : thisMonth > lastMonth ? "up" : thisMonth < lastMonth ? "down" : "same";
    // Unit price: this month's ₹ per base unit against the latest earlier purchase with a quantity.
    const rate = (bs: Buy[]) => {
      const q = bs.filter((b) => b.base && b.amount > 0);
      const qty = q.reduce((s, b) => s + b.base!, 0);
      return qty > 0 ? q.reduce((s, b) => s + b.amount, 0) / qty : null;
    };
    const lastEarlier = [...earlier].reverse().find((b) => b.base && b.amount > 0);
    const rateNow = rate(list.filter((b) => b.month === month));
    const ratePrev = lastEarlier ? rate([lastEarlier]) : null;
    const catalog = first.itemId ? itemById.get(first.itemId) : undefined;
    const unit = catalog?.unitGroupId ? baseUnit.get(String(catalog.unitGroupId)) ?? "" : "";
    const inMonth = list.filter((b) => b.month === month);
    // Days between purchases (same-day buys count once): how long one purchase usually lasts.
    const days = [...new Set(list.map((b) => Math.floor(+b.date / DAY)))];
    const gaps = days.slice(1).map((d, i) => d - days[i]);
    return {
      key: first.key,
      name: list[list.length - 1].name,
      itemId: first.itemId,
      thisMonth, lastMonth,
      timesThisMonth: list.filter((b) => b.month === month).length,
      firstBought: first.date,
      lastBought: list[list.length - 1].date,
      status,
      // Bought in at least three of the last four months, or set up as a recurring payment.
      recurring: list.some((b) => b.recurring) || (first.key !== "m:" && monthsOfLastFour >= 3),
      monthsOfLastFour,
      avgPerMonth: round2(list.filter((b) => recentMonths.has(b.month)).reduce((s, b) => s + b.amount, 0) / Math.max(monthsOfLastFour, 1)),
      unit,
      rateNow: roundRate(rateNow),
      ratePrev: roundRate(ratePrev),
      ratePrevDate: lastEarlier?.date ?? null,
      /** ₹ per base unit in each of the six months shown (null: not bought, or no quantity). */
      rateByMonth: months.map((m) => roundRate(rate(list.filter((b) => b.month === m.month)))),
      /** Base-unit quantity bought this month (weights the personal inflation). */
      baseNow: round2(inMonth.reduce((s, b) => s + (b.base ?? 0), 0)),
      /** Purchase dates inside the six months shown, for the restock timeline. */
      buyDates: list.filter((b) => b.month >= months[0].month).map((b) => b.date),
      /** Median days between purchases, once there are at least two gaps. */
      gapDays: gaps.length >= 2 ? median(gaps) : null,
    };
  }).filter((t) => t.thisMonth > 0 || t.lastMonth > 0 || (t.recurring && t.monthsOfLastFour > 0));

  things.sort((a, b) => b.thisMonth - a.thisMonth || b.lastMonth - a.lastMonth);
  const current = months[months.length - 1];

  // Personal inflation: this month's basket (items with a quantity) at today's prices against the
  // same quantities at each item's previous price. Only items bought before count.
  const basket = things.filter((t) => t.rateNow !== null && t.ratePrev !== null && t.baseNow > 0);
  const atNow = basket.reduce((s, t) => s + t.rateNow! * t.baseNow, 0);
  const atThen = basket.reduce((s, t) => s + t.ratePrev! * t.baseNow, 0);
  const inflation = basket.length && atThen > 0
    ? { change: round2(((atNow - atThen) / atThen) * 100), items: basket.length, now: round2(atNow), then: round2(atThen) }
    : null;
  res.status(200).json({
    success: true,
    month,
    category: { _id: category._id, name: category.name, icon: category.icon, type: category.type, recurring: category.recurring ?? null, isSavings: !!category.isSavings },
    months,
    total: current.total,
    yours: current.yours,
    count: current.count,
    lastMonthTotal: months[months.length - 2].total,
    average,
    /** How many earlier months the average is over (1–3). */
    averageOf: before.length,
    inflation,
    things,
  });
}

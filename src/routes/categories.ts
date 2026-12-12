import { Router } from "express";
import { z } from "zod";
import { validate } from "../middlewares/validate.js";
import { recurringInput } from "../utils/recurring.js";
import { authenticate } from "../middlewares/auth.js";
import {
  getCategories,
  createCategory,
  updateCategory,
  deleteCategory,
  reorderCategories,
} from "../controllers/categoryController.js";
import { getCategoryInsights } from "../controllers/categoryInsightsController.js";

const createSchema = z.object({
  name: z.string().min(1),
  type: z.enum(["income", "expense"]),
  icon: z.string().optional(),
  recurring: recurringInput,
  isSavings: z.boolean().optional(),
  /** Other categories whose items this one offers too (and they its). Absent leaves it as is. */
  shareItemsWith: z.array(z.string()).optional(),
});

const updateSchema = z.object({
  name: z.string().min(1),
  type: z.enum(["income", "expense"]),
  icon: z.string().optional(),
  recurring: recurringInput,
  isSavings: z.boolean().optional(),
  /** Other categories whose items this one offers too (and they its). Absent leaves it as is. */
  shareItemsWith: z.array(z.string()).optional(),
});

const reorderSchema = z.object({
  orderedIds: z.array(z.string()),
});

const router = Router();

router.use(authenticate);

router.get("/", getCategories);
router.get("/:id/insights", getCategoryInsights);
router.post("/", validate(createSchema), createCategory);
router.patch("/reorder", validate(reorderSchema), reorderCategories);
router.put("/:id", validate(updateSchema), updateCategory);
router.delete("/:id", deleteCategory);

export default router;

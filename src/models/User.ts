import mongoose, { Schema, Document } from "mongoose";
import bcrypt from "bcryptjs";

export interface IUser extends Document {
  email: string;
  password: string;
  name: string;
  financialMonthStartDay: number;
  hiddenCategoryIds: mongoose.Types.ObjectId[];
  categoryOrder: mongoose.Types.ObjectId[];
  /** Categories that share item lists, e.g. [[Breakfast, Lunch, Dinner]]. See utils/itemGroups.ts. */
  itemGroups: mongoose.Types.ObjectId[][];
  createdAt: Date;
  comparePassword(candidate: string): Promise<boolean>;
}

const userSchema = new Schema<IUser>({
  email: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true,
  },
  password: {
    type: String,
    required: true,
  },
  name: {
    type: String,
    required: true,
    trim: true,
  },
  financialMonthStartDay: {
    type: Number,
    default: 1,
    min: 1,
    max: 31,
  },
  hiddenCategoryIds: {
    type: [Schema.Types.ObjectId],
    ref: 'Category',
    default: [],
  },
  categoryOrder: {
    type: [Schema.Types.ObjectId],
    ref: 'Category',
    default: [],
  },
  itemGroups: {
    type: [[Schema.Types.ObjectId]],
    default: [],
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

userSchema.pre("save", async function () {
  if (!this.isModified("password")) {
    return;
  }

  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
});

userSchema.methods.comparePassword = async function (
  candidate: string
): Promise<boolean> {
  return bcrypt.compare(candidate, this.password);
};

export const User = mongoose.model<IUser>("User", userSchema);

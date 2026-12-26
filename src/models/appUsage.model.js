import mongoose, { Schema } from "mongoose";

/*
========================================
APP USAGE SCHEMA
----------------------------------------
One record per day with the GPT tokens used by
ALL users together. A new day has no record yet,
so the total starts from 0 without a reset job.
========================================
*/

const appUsageSchema = new Schema({
  // the day in UTC, e.g. "2026-12-26"
  _id: {
    type: String,
  },

  tokensUsed: {
    type: Number,
    default: 0,
  },
}, {
  timestamps: true,
});

export const AppUsage = mongoose.model("AppUsage", appUsageSchema);

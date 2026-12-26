/*
========================================
RECOUNT DOCUMENTS (one-time correction)
----------------------------------------
Sets each user's documentsUploaded counter to the
number of documents they actually have saved.

Preview only (changes nothing):
  node -r dotenv/config scripts/recount-documents.js

Apply the changes:
  node -r dotenv/config scripts/recount-documents.js --apply
========================================
*/

import mongoose from "mongoose";
import connectDB from "../src/configs/db.js";
import { User } from "../src/models/user.model.js";
import { Document } from "../src/models/document.model.js";

const shouldApply = process.argv.includes("--apply");

try {
  await connectDB();

  const users = await User.find().select("username aiUsage.documentsUploaded");
  let wrong = 0;

  for (const user of users) {
    const counter = user.aiUsage?.documentsUploaded ?? 0;
    const actual = await Document.countDocuments({ owner: user._id });

    if (counter === actual) continue;

    wrong++;
    console.log(`${user.username}: counter ${counter} -> ${actual}`);

    if (shouldApply) {
      await User.updateOne(
        { _id: user._id },
        { $set: { "aiUsage.documentsUploaded": actual } }
      );
    }
  }

  console.log(`\n${users.length} users checked, ${wrong} wrong.`);
  if (wrong) {
    console.log(shouldApply ? "Counters updated." : "Preview only. Add --apply to save.");
  }
} catch (error) {
  console.error("Recount failed:", error.message);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}

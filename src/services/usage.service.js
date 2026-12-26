import { User } from "../models/user.model.js";
import { AppUsage } from "../models/appUsage.model.js";
import { ApiError } from "../utils/ApiError.js";
import { env } from "../configs/env.js";

/*
========================================
RESET USAGE IF NEEDED (DAILY RESET)
========================================
*/

const resetUsageIfNeeded = async (ownerId) => {
  const user = await User.findById(ownerId).select("aiUsage");

  if (!user) {
    throw new ApiError(404, "User not found");
  }

  const now = new Date();
  const lastReset = new Date(user.aiUsage.lastUsageReset);
  const hoursSinceReset = (now - lastReset) / (1000 * 60 * 60);

  if (hoursSinceReset >= 24) {
    await User.findByIdAndUpdate(ownerId, {
      $set: {
        "aiUsage.questionsAsked": 0,
        "aiUsage.tokensUsed": 0,
        "aiUsage.lastUsageReset": now,
      },
    });
  }
};

/*
========================================
CHECK AND INCREMENT DOCUMENT USAGE
(ATOMIC — no race condition)
Note: document limit is lifetime, not
daily — tied to storage not usage quota
========================================
*/


const checkAndIncrementDocumentUsage = async (ownerId) => {
  const user = await User.findOneAndUpdate(
    {
      _id: ownerId,
      "aiUsage.documentsUploaded": {
        $lt: env.MAX_DOCUMENTS_PER_USER,
      },
    },
    {
      $inc: {
        "aiUsage.documentsUploaded": 1,
      },
    },
    { new: true }
  );

  if (!user) {
    const exists = await User.exists({ _id: ownerId });

    if (!exists) {
      throw new ApiError(404, "User not found");
    }

    throw new ApiError(
      403,
      `Document upload limit reached. Maximum allowed: ${env.MAX_DOCUMENTS_PER_USER}`
    );
  }

  return true;
};

/*
========================================
DECREMENT DOCUMENT USAGE
called when a document is deleted, or when an
upload fails before a document was saved.
The $gt: 0 check stops it going negative.
========================================
*/

const decrementDocumentUsage = async (ownerId) => {
  await User.updateOne(
    {
      _id: ownerId,
      "aiUsage.documentsUploaded": { $gt: 0 },
    },
    {
      $inc: {
        "aiUsage.documentsUploaded": -1,
      },
    }
  );
};

/*
========================================
CHECK AND INCREMENT QUESTION USAGE
(ATOMIC — no race condition)
Resets daily via resetUsageIfNeeded
========================================
*/

const checkAndIncrementQuestionUsage = async (ownerId) => {
  const user = await User.findOneAndUpdate(
    {
      _id: ownerId,
      "aiUsage.questionsAsked": {
        $lt: env.MAX_QUESTIONS_PER_USER,
      },
    },
    {
      $inc: {
        "aiUsage.questionsAsked": 1,
      },
    },
    { new: true }
  );

  if (!user) {
    const exists = await User.exists({ _id: ownerId });

    if (!exists) {
      throw new ApiError(404, "User not found");
    }

    throw new ApiError(
      403,
      `Daily question limit reached. Maximum allowed: ${env.MAX_QUESTIONS_PER_USER} questions per day`
    );
  }

  return true;
};

/*
========================================
REFUND QUESTION USAGE
called when a question fails, so the user
doesn't lose one of their daily questions.
A failed refund is logged and not thrown, so the
user still sees the original error.
========================================
*/

const refundQuestionUsage = async (ownerId) => {
  try {
    await User.updateOne(
      {
        _id: ownerId,
        "aiUsage.questionsAsked": { $gt: 0 },
      },
      {
        $inc: {
          "aiUsage.questionsAsked": -1,
        },
      }
    );
  } catch (error) {
    console.warn("Question refund failed:", error.message);
  }
};

/*
========================================
CHECK TOKEN LIMIT
called before RAG to block users already
over their daily token limit
========================================
*/

const checkTokenLimit = async (ownerId) => {
  const user = await User.findById(ownerId).select("aiUsage");

  if (!user) {
    throw new ApiError(404, "User not found");
  }

  if (user.aiUsage.tokensUsed >= env.MAX_TOKENS_PER_USER) {
    throw new ApiError(
      403,
      `Daily token limit reached. Maximum allowed: ${env.MAX_TOKENS_PER_USER} tokens per day`
    );
  }

  return true;
};

/*
========================================
CHECK APP-WIDE TOKEN LIMIT
called before RAG. Stops all GPT calls for the
day once every user together has used the cap.
========================================
*/

const getTodayKey = () => new Date().toISOString().slice(0, 10); // UTC day

const checkAppTokenLimit = async () => {
  const usage = await AppUsage.findById(getTodayKey()).lean();

  if ((usage?.tokensUsed ?? 0) >= env.MAX_APP_TOKENS_PER_DAY) {
    throw new ApiError(
      429,
      "Documind has reached its usage limit for today. Please try again tomorrow."
    );
  }
};

/*
========================================
INCREMENT TOKEN USAGE
called after each GPT response with its actual
token count. Adds to the user's daily total and
to the app-wide daily total.
========================================
*/

const incrementTokenUsage = async (ownerId, tokens) => {
  if (!Number.isFinite(tokens) || tokens <= 0) {
    console.warn(
      `incrementTokenUsage: invalid token value "${tokens}" for user ${ownerId} — skipping`
    );
    return;
  }

  await Promise.all([
    User.findByIdAndUpdate(
      ownerId,
      {
        $inc: {
          "aiUsage.tokensUsed": tokens,
        },
      }
    ),

    // upsert creates today's record on the first question of the day
    AppUsage.updateOne(
      { _id: getTodayKey() },
      { $inc: { tokensUsed: tokens } },
      { upsert: true }
    ),
  ]);
};



/*
========================================
GET USER USAGE
returned to client so frontend can
display usage stats / limits
========================================
*/

const getUserUsage = async (ownerId) => {
  const user = await User.findById(ownerId).select("aiUsage");

  if (!user) {
    throw new ApiError(404, "User not found");
  }

  return {
    documentsUploaded: user.aiUsage.documentsUploaded,
    documentsLimit: env.MAX_DOCUMENTS_PER_USER,
    documentsRemaining: Math.max(
      0,
      env.MAX_DOCUMENTS_PER_USER - user.aiUsage.documentsUploaded
    ),

    questionsAsked: user.aiUsage.questionsAsked,
    questionsLimit: env.MAX_QUESTIONS_PER_USER,
    questionsRemaining: Math.max(
      0,
      env.MAX_QUESTIONS_PER_USER - user.aiUsage.questionsAsked
    ),

    tokensUsed: user.aiUsage.tokensUsed,
    tokensLimit: env.MAX_TOKENS_PER_USER,
    tokensRemaining: Math.max(
      0,
      env.MAX_TOKENS_PER_USER - user.aiUsage.tokensUsed
    ),

    lastUsageReset: user.aiUsage.lastUsageReset,
    nextResetAt: new Date(
      new Date(user.aiUsage.lastUsageReset).getTime() +
      24 * 60 * 60 * 1000
    ),
  };
};


export {
  resetUsageIfNeeded,
  checkAndIncrementDocumentUsage,
  decrementDocumentUsage,
  checkAndIncrementQuestionUsage,
  refundQuestionUsage,
  checkTokenLimit,
  checkAppTokenLimit,
  incrementTokenUsage,
  getUserUsage,
};
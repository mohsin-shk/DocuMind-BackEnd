import { Chat } from "../models/chat.model.js";
import { Message } from "../models/message.model.js";
import { Document } from "../models/document.model.js";
import { ApiError } from "../utils/ApiError.js";
import { askQuestion, generateChatTitle } from "./rag.service.js";
import { env } from "../configs/env.js";
import { resetUsageIfNeeded, checkAndIncrementQuestionUsage, refundQuestionUsage, checkTokenLimit, checkAppTokenLimit, incrementTokenUsage, } from "./usage.service.js";

/*
========================================
CREATE CHAT
========================================
*/

const createChat = async ({
  ownerId,
  title,
  documentIds = [],
}) => {
  /*
  ========================================
  VALIDATE INPUT
  ========================================
  */

  if (!ownerId) {
    throw new ApiError(
      400,
      "Owner ID is required"
    );
  }

  /*
  ========================================
  VALIDATE DOCUMENT IDS
  ========================================
  */

  if (
    !Array.isArray(documentIds) || documentIds.length === 0
  ) {
    throw new ApiError(
      400,
      "At least one document is required to start a chat"
    );
  }

  /*
  ========================================
  REMOVE DUPLICATES
  ========================================
  */

  const uniqueDocumentIds = [
    ...new Set(documentIds),
  ];

  /*
  ========================================
  VALIDATE DOCUMENT OWNERSHIP
  ========================================
  */

  const documents =
    await Document.find({
      _id: {
        $in: uniqueDocumentIds,
      },

      owner: ownerId,
      isDeleted: false,
    }).select("_id processingStatus title");

  if (
    documents.length !==
    uniqueDocumentIds.length
  ) {
    throw new ApiError(
      403,
      "One or more documents are invalid or do not belong to you"
    );
  }

  /*
  ========================================
  ONLY "READY" DOCUMENTS CAN BE USED
  ----------------------------------------
  Anything else has no chunks in Pinecone, so every
  question would end in "couldn't find".
  ========================================
  */

  const notReady = documents.find(
    (doc) => doc.processingStatus !== "ready"
  );

  if (notReady) {
    throw new ApiError(
      400,
      notReady.processingStatus === "failed"
        ? `"${notReady.title}" could not be processed. Delete it and upload it again.`
        : `"${notReady.title}" is still being processed. Please try again shortly.`
    );
  }

  /*
  ========================================
  CREATE CHAT
  ========================================
  */

  const chatTitle = title?.trim() || "New Chat";

  const chat = await Chat.create({
    owner: ownerId,
    title: chatTitle,
    documents:
      uniqueDocumentIds,
  });

  /*
  ========================================
  RETURN CHAT
  ========================================
  */

  return chat;

}

/*
========================================
SEND MESSAGE
========================================
*/

const sendMessage = async ({
  ownerId,
  chatId,
  content,
}) => {
  /*
 ========================================
 VALIDATE INPUT
 ========================================
 */

  if (
    !ownerId ||
    !chatId ||
    !content?.trim()
  ) {
    throw new ApiError(
      400,
      "Owner ID, chat ID and content are required"
    );
  }

  /*
    ========================================
    TOKEN CHECKS — before any AI work
    ========================================
    */

  await checkAppTokenLimit();
  await resetUsageIfNeeded(ownerId);
  await checkTokenLimit(ownerId);

  /*
  ========================================
  FETCH CHAT
  ========================================
  */

  const chat =
    await Chat.findOne({
      _id: chatId,
      owner: ownerId,
    });

  if (!chat) {
    throw new ApiError(
      404,
      "Chat not found"
    );
  }

  /*
  ========================================
  USE ONE QUESTION, GIVE IT BACK ON FAILURE
  ========================================
  */

  await checkAndIncrementQuestionUsage(ownerId);

  try {
    return await answerQuestion({ ownerId, chat, content });
  } catch (error) {
    await refundQuestionUsage(ownerId);
    throw error;
  }
}

/*
========================================
ANSWER QUESTION
----------------------------------------
Both messages are saved together as the very last
step. If anything fails before that, the chat is
left without an unanswered question.
========================================
*/

const answerQuestion = async ({
  ownerId,
  chat,
  content,
}) => {
  const askedAt = new Date();

  /*
 ========================================
 CHECK FIRST MESSAGE + FETCH HISTORY
 ========================================
 */

  const existingMessages = await Message.find({
    chat: chat._id,
  }).sort({ createdAt: -1 }).limit(6);

  const isFirstMessage = existingMessages.length === 0;

  const conversationHistory = existingMessages.reverse().map((msg) => ({
    role: msg.role,
    content: msg.content,
  }));

  /*
  ========================================
  RUN RAG PIPELINE
  ========================================
  */


  const ragResponse =
    await askQuestion({
      ownerId,
      question: content,
      documentIds: chat.documents || [],
      conversationHistory,
    });

  /*
========================================
CALCULATE RESPONSE TIME
========================================
*/

  const responseTime =
    Date.now() - askedAt.getTime();

  /*
    ========================================
    INCREMENT TOKEN USAGE AFTER RAG
    ========================================
    */

  await incrementTokenUsage(
    ownerId,
    ragResponse.tokenUsage?.total_tokens || 0
  );

  /*
 ========================================
 UPDATE CHAT + OPTIONAL TITLE
 ========================================
 */

  if (isFirstMessage) {
    const documentTitles = await Document.find({
      _id: { $in: chat.documents },
    }).select("title").then((docs) => docs.map((d) => d.title));

    const { title, tokensUsed } = await generateChatTitle({
      question: content,
      documentTitles,
    });

    chat.title = title;

    if (tokensUsed) {
      await incrementTokenUsage(ownerId, tokensUsed);
    }
  }

  chat.lastMessageAt = new Date();
  await chat.save(); // ← single save, handles both title + timestamp


  /*
  ========================================
  STORE QUESTION + ANSWER
  ----------------------------------------
  Messages are sorted by createdAt, so the question
  keeps the time it was asked and stays first.
  ========================================
  */

  const [userMessage, assistantMessage] =
    await Message.insertMany([{
      chat: chat._id,
      role: "user",
      content: content.trim(),
      createdAt: askedAt,
    }, {
      chat: chat._id,
      role: "assistant",
      content: ragResponse.answer,
      sources: ragResponse.sources,
      tokenUsage: {
        promptTokens:
          ragResponse
            .tokenUsage
            ?.prompt_tokens || 0,

        completionTokens:
          ragResponse
            .tokenUsage
            ?.completion_tokens ||
          0,

        totalTokens:
          ragResponse
            .tokenUsage
            ?.total_tokens || 0,
      },

      model:
        env.OPENAI_CHAT_MODEL,

      responseTime,
    }]);


  /*
  ========================================
  RETURN RESPONSE
  ========================================
  */
  return {
    chatId: chat._id,
    userMessage,
    assistantMessage,
  };
}


/*
========================================
GET CHAT MESSAGES
========================================
*/

const getChatMessages = async ({
  ownerId,
  chatId,
}) => {
  /*
    ========================================
    VALIDATE INPUT
    ========================================
    */

  if (!ownerId || !chatId) {
    throw new ApiError(
      400,
      "Owner ID and chat ID are required"
    );
  }

  /*
  ========================================
  FETCH CHAT
  ========================================
  */

  const chat =
    await Chat.findOne({
      _id: chatId,

      owner: ownerId,
    }).populate({
      path: "documents",

      select:
        "title originalName fileType",
    });

  if (!chat) {
    throw new ApiError(
      404,
      "Chat not found"
    );
  }

  /*
  ========================================
  FETCH MESSAGES
  ========================================
  */

  const messages =
    await Message.find({
      chat: chat._id,
    }).sort({
      createdAt: 1,
    });

  /*
  ========================================
  RETURN CHAT HISTORY
  ========================================
  */

  return {
    chat,

    messages,
  };

}

/*
========================================
GET USER CHATS
========================================
*/

const getUserChats = async (
  ownerId
) => {
  /*
   ========================================
   VALIDATE INPUT
   ========================================
   */

  if (!ownerId) {
    throw new ApiError(
      400,
      "Owner ID is required"
    );
  }

  /*
  ========================================
  FETCH USER CHATS
  ========================================
  */

  const chats = await Chat.find({
    owner: ownerId,
  })
    .populate({
      path: "documents",

      select:
        "title originalName fileType",
    })

    .sort({
      lastMessageAt: -1,
    }).lean();

  if (!chats.length) return [];

  /*
    ========================================
    FETCH ALL LATEST MESSAGES IN ONE QUERY
    ========================================
  */

  const chatIds = chats.map((chat) => chat._id);

  const latestMessages = await Message.aggregate([
    {
      $match: {
        chat: { $in: chatIds },
      },
    },
    {
      $sort: { createdAt: -1 },
    },
    {
      $group: {
        _id: "$chat",            // group by chatId
        role: { $first: "$role" },
        content: { $first: "$content" },
        createdAt: { $first: "$createdAt" },
      },
    },
  ]);

  const latestMessageMap = new Map(
    latestMessages.map((msg) => [
      msg._id.toString(),
      {
        role: msg.role,
        content: msg.content,
        createdAt: msg.createdAt,
      },
    ])
  );

  /*
    ========================================
    FORMAT AND RETURN
    ========================================
    */

  return chats.map((chat) => ({
    _id: chat._id,
    title: chat.title,
    documents: chat.documents,
    documentCount: chat.documents.length,
    lastMessage: latestMessageMap.get(chat._id.toString()) || null,
    lastMessageAt: chat.lastMessageAt,
    createdAt: chat.createdAt,
  }));


}

/*
========================================
DELETE CHAT
========================================
*/

const deleteChat = async ({
  ownerId,
  chatId,
}) => {
  /*
  ========================================
  VALIDATE INPUT
  ========================================
  */

  if (!ownerId || !chatId) {
    throw new ApiError(
      400,
      "Owner ID and chat ID are required"
    );
  }

  /*
  ========================================
  FETCH CHAT
  ========================================
  */

  const chat =
    await Chat.findOne({
      _id: chatId,

      owner: ownerId,
    });

  if (!chat) {
    throw new ApiError(
      404,
      "Chat not found"
    );
  }

  /*
  ========================================
  DELETE MESSAGES
  ========================================
  */

  await Message.deleteMany({
    chat: chat._id,
  });

  /*
  ========================================
  DELETE CHAT
  ========================================
  */
  await Chat.findByIdAndDelete(
    chat._id
  );

  /*
  ========================================
  RETURN DELETED CHAT
  ========================================
  */

  return chat;
}

export { createChat, sendMessage, getChatMessages, getUserChats, deleteChat, };
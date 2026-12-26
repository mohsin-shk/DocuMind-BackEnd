import { env } from "../configs/env.js";
import { ApiError } from "../utils/ApiError.js";
import { generateEmbedding } from "./embedding.service.js";
import { queryDocumentEmbeddings } from "./pinecone.service.js";
import { openai } from "./openai.service.js";

// chunks scoring below this are treated as unrelated to the question
const MIN_RELEVANCE_SCORE = 0.5;

// the prompt tells GPT to use this exact sentence, and isNotFoundAnswer looks for it
const NOT_FOUND_ANSWER =
  "I could not find this information in the uploaded documents.";

/*
========================================
GENERATE CHAT TITLE
========================================
*/

const generateChatTitle = async ({
  question,
  documentTitles = [],
}) => {
  try {
    const context = documentTitles.length
      ? `Documents: ${documentTitles.join(", ")}`
      : "";

    const completion = await openai.chat.completions.create({
      model: env.OPENAI_CHAT_MODEL,
      temperature: 0.3,
      max_tokens: 20,
      messages: [
        {
          role: "system",
          content: `Generate a short, specific chat title (max 6 words) based on the user's first question and document context. Return ONLY the title, no quotes, no punctuation at the end.`,
        },
        {
          role: "user",
          content: `${context}\nFirst question: "${question}"`,
        },
      ],
    });

    const generated = completion.choices?.[0]?.message?.content?.trim();

    return {
      title: generated || question.slice(0, 50), // fallback to truncated question
      tokensUsed: completion.usage?.total_tokens || 0,
    };

  } catch {
    return { title: question.slice(0, 50), tokensUsed: 0 }; // never crash over a title
  }
};

/*
========================================
REWRITE FOLLOW-UP QUESTION
----------------------------------------
Pinecone only sees the text we embed, so
"explain the second one" finds nothing useful.
This turns it into a standalone question.
Used for SEARCH only, never shown to the user.
========================================
*/

const NO_TOKENS = Object.freeze({
  prompt_tokens: 0,
  completion_tokens: 0,
  total_tokens: 0,
});

const rewriteQuestion = async ({
  question,
  conversationHistory = [],
}) => {
  // first question in a chat: nothing to resolve, skip the API call
  if (!conversationHistory.length) {
    return { searchQuery: question, tokenUsage: NO_TOKENS };
  }

  try {
    const transcript = conversationHistory
      .slice(-4) // last 4 messages are enough to resolve "it" / "the second one"
      .map((msg) => `${msg.role}: ${msg.content}`)
      .join("\n");

    const completion = await openai.chat.completions.create({
      model: env.OPENAI_CHAT_MODEL,
      temperature: 0,
      max_tokens: 80,
      messages: [
        {
          role: "system",
          content: `Rewrite the user's latest question so it makes sense without the conversation.
Replace words like "it", "that" or "the second one" with what they refer to.
Do NOT answer the question.
If it already makes sense on its own, return it unchanged.
Return ONLY the question.`,
        },
        {
          role: "user",
          content: `CONVERSATION:\n${transcript}\n\nLATEST QUESTION:\n${question}`,
        },
      ],
    });

    const choice = completion.choices?.[0];
    const rewritten = choice?.message?.content?.trim();

    // an empty or cut-off rewrite is worse than the original question
    const isUsable = rewritten && choice.finish_reason !== "length";

    return {
      searchQuery: isUsable ? rewritten : question,
      tokenUsage: completion.usage || NO_TOKENS,
    };
  } catch (error) {
    // never fail the user's question over a rewrite
    console.warn("Question rewrite failed, using original:", error.message);
    return { searchQuery: question, tokenUsage: NO_TOKENS };
  }
};

/*
========================================
BUILD RAG CONTEXT
========================================
*/

const buildContext = (matches) => {
  return matches
    .map((match, index) => {
      return `
[Source ${index + 1}]
Document: ${match.metadata.title}

Content:
${match.metadata.text}
`;
    })
    .join("\n\n");
};

/*
========================================
EXTRACT SOURCES
========================================
*/

const extractSources = (matches) => {
  const uniqueSources = new Map();

  matches.forEach((match) => {
    const documentId =
      match.metadata.documentId;

    if (
      !uniqueSources.has(documentId)
    ) {
      uniqueSources.set(
        documentId,
        {
          documentId,

          title:
            match.metadata.title,
        }
      );
    }
  });

  return Array.from(
    uniqueSources.values()
  );
};

/*
========================================
DETECT "NOT FOUND" ANSWERS
----------------------------------------
Checks the START of the answer only, so a partial
answer that mentions a gap later keeps its sources.
========================================
*/

const isNotFoundAnswer = (answer) =>
  answer
    .trim()
    .replace(/^["']/, "") // GPT sometimes copies the quotes from the prompt
    .startsWith(NOT_FOUND_ANSWER);

/*
========================================
ASK QUESTION USING RAG
========================================
*/

const askQuestion = async ({
  ownerId,
  question,
  documentIds = [],
  conversationHistory = [],
}) => {
  /*
  ========================================
  VALIDATE INPUT
  ========================================
  */

  if (!ownerId || !question?.trim()) {
    throw new ApiError(
      400,
      "Owner ID and question are required"
    );
  }

  /*
========================================
VALIDATE DOCUMENT IDS
========================================
*/

  if (
    !Array.isArray(documentIds)
  ) {
    throw new ApiError(
      400,
      "documentIds must be an array"
    );
  }

  try {
    /*
    ========================================
    MAKE FOLLOW-UP QUESTIONS SEARCHABLE
    ========================================
    */

    const { searchQuery, tokenUsage: rewriteTokens } =
      await rewriteQuestion({
        question,
        conversationHistory,
      });

    /*
    ========================================
    GENERATE QUERY EMBEDDING
    ========================================
    */

    const queryEmbedding =
      await generateEmbedding(
        searchQuery
      );

    /*
    ========================================
    RETRIEVE RELEVANT CHUNKS
    ========================================
    */

    const matches =
      await queryDocumentEmbeddings({
        ownerId,
        queryEmbedding,
        // topK: 5,
        topK: documentIds.length > 1 ? 10 : 5,
        documentIds,
      });

    /*
    ========================================
    KEEP ONLY RELEVANT CHUNKS
    ----------------------------------------
    Both the prompt and the sources use this list,
    so we can only cite what GPT actually saw.
    ========================================
    */

    const relevantMatches = matches.filter(
      (match) => match.score >= MIN_RELEVANCE_SCORE
    );

    /*
    ========================================
    HANDLE EMPTY RETRIEVAL
    ========================================
    */

    if (!relevantMatches.length) {
      return {
        answer:
          "I couldn't find relevant information in your uploaded documents.",

        sources: [],
        tokenUsage: rewriteTokens,
      };
    }

    /*
    ========================================
    BUILD CONTEXT
    ========================================
    */

    const context =
      buildContext(relevantMatches);

    /*
    ========================================
    GENERATE AI RESPONSE
    ========================================
    */

    const completion =
      await openai.chat.completions.create(
        {
          model: env.OPENAI_CHAT_MODEL,
          temperature: 0.2,
          max_tokens: 1000,
          messages: [
            {
              role: "system",

              content: `
You are DocuMind AI.

Answer the user's question ONLY using the provided document context.

Use the earlier conversation ONLY to understand what the user is referring to (for example "it" or "the second one").
Do not treat earlier answers as facts. Facts must come from the document context.

If the answer cannot be found in the context, say:
"${NOT_FOUND_ANSWER}"

Do not hallucinate.
Do not invent facts.
Be concise but helpful.
`,
            },
            ...conversationHistory,
            {
              role: "user",

              content: `
DOCUMENT CONTEXT:

${context}

-----------------------------------

QUESTION:
${question}
`,
            },
          ],
        }
      );

    /*
    ========================================
    EXTRACT ANSWER
    ========================================
    */

    // const answer =
    //   completion.choices?.[0]
    //     ?.message?.content;
    // console.log("TOKEN USAGE:", completion.usage);
    const choice = completion.choices?.[0];
    const answer = choice?.message?.content;
    const finishReason = choice?.finish_reason;

    if (!answer) {
      throw new ApiError(
        500,
        "Failed to generate AI response"
      );
    }

    if (finishReason === "length") {
      console.warn("RAG response was truncated — consider increasing max_tokens");
    }

    /*
    ========================================
    EXTRACT SOURCES
    ========================================
    */

    const sources = isNotFoundAnswer(answer)
      ? []
      : extractSources(relevantMatches);

    /*
    ========================================
    RETURN RESPONSE
    ========================================
    */

    return {
      answer,
      sources,
      // answer tokens + rewrite tokens, so the daily limit counts both
      tokenUsage: {
        prompt_tokens: (completion.usage?.prompt_tokens || 0) + rewriteTokens.prompt_tokens,
        completion_tokens: (completion.usage?.completion_tokens || 0) + rewriteTokens.completion_tokens,
        total_tokens: (completion.usage?.total_tokens || 0) + rewriteTokens.total_tokens,
      },
    };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(
      500,
      error.message ||
      "Failed to process RAG request"
    );
  }
};

export { askQuestion, generateChatTitle };
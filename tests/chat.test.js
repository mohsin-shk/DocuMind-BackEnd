import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  request, createUser, createDocument, models, db, openai, pinecone, match, resetServices, logs,
} from "./helpers/testApp.js";

beforeEach(resetServices);

const NOT_FOUND = "I could not find this information in the uploaded documents.";
const FOLLOW_UP = "Explain the second one";

const startChat = async ({ history = 0, user } = {}) => {
  user ??= await createUser();
  const document = await createDocument(user);
  const chat = await models.Chat.create({ owner: user._id, title: "New Chat", documents: [document._id] });

  for (let i = 0; i < history; i++) {
    const number = Math.floor(i / 2) + 1;
    await models.Message.create({
      chat: chat._id,
      role: i % 2 ? "assistant" : "user",
      content: `${i % 2 ? "A" : "Q"}${number}`,
      createdAt: new Date(2020, 0, 1, 0, i),
    });
  }

  const ask = (content = FOLLOW_UP) =>
    request("POST", `/chats/${chat._id}/messages`, { user, body: { content } });
  const saved = () => [...db.messages.values()].filter((m) => String(m.chat) === String(chat._id));

  return { user, chat, ask, saved };
};

const sourcesOf = (response) => response.body.data.assistantMessage.sources.map((s) => s.title);
const today = () => new Date().toISOString().slice(0, 10);

/* ---------- Memory ---------- */

test("GPT receives the last 6 messages, oldest first, before the question", async () => {
  const { ask } = await startChat({ history: 20 });
  await ask();

  const { messages } = openai.calls.answer[0];
  assert.deepEqual(messages.map((m) => m.role), ["system", "user", "assistant", "user", "assistant", "user", "assistant", "user"]);
  assert.deepEqual(messages.slice(1, -1).map((m) => m.content), ["Q8", "A8", "Q9", "A9", "Q10", "A10"]);
  assert.match(messages.at(-1).content, /text of doc1/);
});

test("a first question is searched as it is, with no rewrite call", async () => {
  const { ask } = await startChat();
  await ask();

  assert.equal(openai.calls.rewrite.length, 0);
  assert.deepEqual(openai.embedded, [FOLLOW_UP]);
});

test("a follow-up is rewritten for the search, but GPT answers the original", async () => {
  const { ask } = await startChat({ history: 6 });
  await ask();

  assert.deepEqual(openai.embedded, ["Rewritten question?"]);
  const prompt = openai.calls.answer[0].messages.at(-1).content;
  assert.match(prompt, /Explain the second one/);
  assert.doesNotMatch(prompt, /Rewritten question/);
});

for (const [name, breakIt] of [
  ["fails", () => { openai.fail.rewrite = "down"; }],
  ["is empty", () => { openai.reply.rewrite = ""; }],
  ["is cut off", () => { openai.reply.finishReason = "length"; }],
]) {
  test(`if the rewrite ${name}, the original question is searched`, async () => {
    const { ask } = await startChat({ history: 2 });
    breakIt();

    assert.equal((await ask()).status, 200);
    assert.deepEqual(openai.embedded, [FOLLOW_UP]);
  });
}

/* ---------- Sources ---------- */

test("only documents whose chunks reached GPT are cited", async () => {
  const { ask } = await startChat();
  pinecone.matches = [match("doc1", 0.9), match("doc1", 0.8), match("doc2", 0.2)];

  assert.deepEqual(sourcesOf(await ask()), ["doc1"]);
  assert.doesNotMatch(openai.calls.answer[0].messages.at(-1).content, /text of doc2/);
});

test("a 'not found' answer has no sources, a partial answer keeps them", async () => {
  const { ask } = await startChat();

  openai.reply.answer = NOT_FOUND;
  assert.deepEqual(sourcesOf(await ask()), []);

  openai.reply.answer = `The war ended in 1945. ${NOT_FOUND}`;
  assert.deepEqual(sourcesOf(await ask()), ["doc1"]);
});

test("GPT is not called when nothing relevant is found", async () => {
  const { ask } = await startChat();
  pinecone.matches = [match("doc1", 0.1)];

  const response = await ask();
  assert.equal(response.status, 200);
  assert.deepEqual(sourcesOf(response), []);
  assert.equal(openai.calls.answer.length, 0);
});

/* ---------- Token limits ---------- */

test("answer, title and rewrite tokens count for the user and the whole app", async () => {
  const { user, ask } = await startChat();

  await ask(); // answer 2000 + title 50
  assert.equal(user.aiUsage.tokensUsed, 2050);

  await ask(); // answer 2000 + rewrite 100
  assert.equal(user.aiUsage.tokensUsed, 4150);
  assert.equal(db.appUsage.get(today()).tokensUsed, 4150);
});

test("at the app-wide cap: blocked, no GPT call, no question used", async () => {
  const { user, ask } = await startChat();
  await models.AppUsage.create({ _id: today(), tokensUsed: 100000 });

  const response = await ask();
  assert.equal(response.status, 429);
  assert.match(response.body.message, /try again tomorrow/);
  assert.equal(openai.calls.answer.length, 0);
  assert.equal(user.aiUsage.questionsAsked, 0);
});

test("the app-wide cap starts again on a new day", async () => {
  const { ask } = await startChat();
  await models.AppUsage.create({ _id: "2000-01-01", tokensUsed: 999999 });

  assert.equal((await ask()).status, 200);
});

test("the personal token limit still applies", async () => {
  const { user, ask } = await startChat();
  user.set("aiUsage.tokensUsed", 50000);

  assert.equal((await ask()).status, 403);
});

/* ---------- Failed questions ---------- */

test("a successful question is saved before its answer", async () => {
  const { user, ask, saved } = await startChat();
  await ask("  hello  ");

  const [question, answer] = saved();
  assert.equal(saved().length, 2);
  assert.equal(question.content, "hello");
  assert.equal(answer.role, "assistant");
  assert.ok(question.createdAt <= answer.createdAt);
  assert.equal(user.aiUsage.questionsAsked, 1);
});

for (const [name, breakIt] of [
  ["GPT", () => { openai.fail.answer = "down"; }],
  ["Pinecone", () => { pinecone.fail.query = "down"; }],
]) {
  test(`if ${name} fails, nothing is saved and the question is given back`, async () => {
    const { user, ask, saved } = await startChat();
    breakIt();

    assert.equal((await ask()).status, 500);
    assert.equal(saved().length, 0);
    assert.equal(user.aiUsage.questionsAsked, 0);
  });
}

test("asking in a chat that doesn't exist uses no question", async () => {
  const user = await createUser();
  const response = await request("POST", "/chats/64c000000000000000000099/messages", { user, body: { content: "hi" } });

  assert.equal(response.status, 404);
  assert.equal(user.aiUsage.questionsAsked, 0);
});

test("a user cannot ask in someone else's chat", async () => {
  const { chat } = await startChat();
  const stranger = await createUser();
  const response = await request("POST", `/chats/${chat._id}/messages`, { user: stranger, body: { content: "hi" } });

  assert.equal(response.status, 404);
});

test("provider errors are hidden, and logged under the ID the user sees", async () => {
  const { ask } = await startChat();
  openai.fail.answer = "Incorrect API key provided: sk-secret";

  const { status, body } = await ask();
  assert.equal(status, 500);
  assert.doesNotMatch(JSON.stringify(body), /sk-secret/);
  assert.match(body.message, new RegExp(body.errorId));
  assert.ok(logs.some((line) => line.includes(body.errorId) && line.includes("sk-secret")));
});

/* ---------- Creating chats ---------- */

for (const [status, expected] of [["ready", 201], ["failed", 400], ["processing", 400]]) {
  test(`creating a chat with a "${status}" document returns ${expected}`, async () => {
    const user = await createUser();
    const document = await createDocument(user, { processingStatus: status });
    const response = await request("POST", "/chats", { user, body: { documentIds: [document._id] } });

    assert.equal(response.status, expected);
  });
}

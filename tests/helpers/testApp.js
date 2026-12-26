/*
========================================
TEST APP
----------------------------------------
Starts the real Express app with every outside
service replaced: OpenAI, Pinecone, Cloudinary and
MongoDB. Tests are free and never touch real data.

Each test file runs in its own process, so rate
limits and stored data are not shared between files.
========================================
*/

import { mock } from "node:test";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import { v2 as cloudinary } from "cloudinary";
import { fakeModel } from "./fakeModel.js";

Object.assign(process.env, {
  NODE_ENV: "production", // hides stack traces, like the live server
  CORS_ORIGIN: "http://localhost",
  MONGODB_URI: "mongodb://unused",
  ACCESS_TOKEN_SECRET: "test-access",
  ACCESS_TOKEN_EXPIRY: "15m",
  REFRESH_TOKEN_SECRET: "test-refresh",
  REFRESH_TOKEN_EXPIRY: "10d",
  CLOUDINARY_CLOUD_NAME: "test",
  CLOUDINARY_API_KEY: "test",
  CLOUDINARY_API_SECRET: "test",
  OPENAI_API_KEY: "test",
  OPENAI_CHAT_MODEL: "test-model",
  PINECONE_API_KEY: "test",
  PINECONE_INDEX_NAME: "test",
  TRUST_PROXY_HOPS: "1",
  MAX_DOCUMENTS_PER_USER: "5",
  MAX_QUESTIONS_PER_USER: "10",
  MAX_TOKENS_PER_USER: "50000",
  MAX_APP_TOKENS_PER_DAY: "100000",
});

const src = (path) => new URL(`../../src/${path}`, import.meta.url).href;

/* ---------- OpenAI ---------- */

const VECTOR = Array.from({ length: 1536 }, (_, i) => Math.fround(Math.sin(i) / 20));

export const openai = {
  embedded: [], // every text sent for embedding
  calls: { rewrite: [], answer: [], title: [] },
  reply: {},
  fail: {}, // e.g. openai.fail.answer = "message"
};

const kindOf = ({ max_tokens }) =>
  ({ 80: "rewrite", 1000: "answer", 20: "title" })[max_tokens];

mock.module(src("services/openai.service.js"), {
  namedExports: {
    openai: {
      embeddings: {
        create: async ({ input }) => {
          const texts = [input].flat();
          if (openai.fail.embedding) throw new Error(openai.fail.embedding);
          // OpenAI's real limits per request
          if (texts.length > 2048) throw new Error("too many inputs");
          if (texts.join("").length / 4 > 300_000) throw new Error("too many tokens");
          openai.embedded.push(...texts);
          return { data: texts.map((_, index) => ({ index, embedding: VECTOR })) };
        },
      },
      chat: {
        completions: {
          create: async (request) => {
            const kind = kindOf(request);
            openai.calls[kind].push(request);
            if (openai.fail[kind]) throw new Error(openai.fail[kind]);
            const total = { rewrite: 100, answer: 2000, title: 50 }[kind];
            return {
              choices: [{
                message: { content: openai.reply[kind] },
                finish_reason: openai.reply.finishReason ?? "stop",
              }],
              usage: { prompt_tokens: total - 10, completion_tokens: 10, total_tokens: total },
            };
          },
        },
      },
    },
  },
});

/* ---------- Pinecone ---------- */

export const pinecone = {
  vectors: new Map(),
  matches: [],
  fail: {},
};

const notFound = () => Object.assign(new Error("Namespace not found"), { name: "PineconeNotFoundError" });

mock.module("@pinecone-database/pinecone", {
  namedExports: {
    Pinecone: class {
      index() {
        return {
          namespace: () => ({
            query: async () => {
              if (pinecone.fail.query) throw new Error(pinecone.fail.query);
              return { matches: pinecone.matches };
            },
            upsert: async ({ records }) => {
              // Pinecone's real limit per request
              if (Buffer.byteLength(JSON.stringify(records)) > 2 * 1024 * 1024) {
                throw new Error("Request size exceeds 2MB");
              }
              if (pinecone.fail.upsertAfter !== undefined && pinecone.vectors.size >= pinecone.fail.upsertAfter) {
                throw new Error("pinecone down");
              }
              for (const record of records) pinecone.vectors.set(record.id, record);
            },
            deleteMany: async ({ ids }) => {
              if (pinecone.fail.delete) throw new Error(pinecone.fail.delete);
              if (ids.length > 1000) throw new Error("Cannot delete more than 1000 ids");
              if (!pinecone.vectors.size) throw notFound();
              for (const id of ids) pinecone.vectors.delete(id);
            },
          }),
        };
      }
    },
  },
});

/* ---------- Cloudinary ---------- */

export const storage = { files: new Set(), fail: {}, onUpload: null };

cloudinary.uploader.upload = async (path) => {
  await storage.onUpload?.(path);
  if (storage.fail.upload) throw new Error(storage.fail.upload);
  const id = `file-${Math.random()}`;
  storage.files.add(id);
  return { secure_url: `https://files.test/${id}`, public_id: id };
};

cloudinary.uploader.destroy = async (id) => {
  if (storage.fail.destroy) throw new Error(storage.fail.destroy);
  storage.files.delete(id);
  return { result: "ok" };
};

/* ---------- Logs ---------- */

export const logs = [];
const capture = (...args) => logs.push(args.map((arg) => arg?.stack ?? String(arg)).join(" "));
console.warn = capture;
console.error = capture;
mock.module("morgan", { defaultExport: () => (req, res, next) => next() });

/* ---------- Database ---------- */

const { User } = await import(src("models/user.model.js"));
const { Document } = await import(src("models/document.model.js"));
const { Chat } = await import(src("models/chat.model.js"));
const { Message } = await import(src("models/message.model.js"));
const { AppUsage } = await import(src("models/appUsage.model.js"));

export const models = { User, Document, Chat, Message, AppUsage };

export const db = {
  users: fakeModel(User),
  documents: fakeModel(Document),
  chats: fakeModel(Chat),
  messages: fakeModel(Message),
  appUsage: fakeModel(AppUsage),
};

/* ---------- App ---------- */

export const { app } = await import(src("app.js"));

const server = app.listen(0);
await new Promise((resolve) => server.once("listening", resolve));
server.unref();

export const origin = `http://127.0.0.1:${server.address().port}`;

let requestCount = 0;

export const request = async (method, path, { user, body, form, ip } = {}) => {
  const response = await fetch(`${origin}/api/v1${path}`, {
    method,
    headers: {
      // a new IP by default, so tests don't use up each other's rate limits
      "x-forwarded-for": ip ?? `10.1.${requestCount >> 8}.${requestCount++ & 255}`,
      connection: "close",
      ...(user && { authorization: `Bearer ${jwt.sign({ _id: user._id }, "test-access")}` }),
      ...(body && { "content-type": "application/json" }),
    },
    body: form ?? (body && JSON.stringify(body)),
  });

  return { status: response.status, body: await response.json() };
};

const passwordHash = bcrypt.hashSync("right-password", 4);
let userCount = 0;

export const createUser = async (data = {}) => {
  const name = `user${userCount++}`;
  return models.User.create({
    fullName: "Test User",
    username: name,
    email: `${name}@test.com`,
    password: passwordHash,
    ...data,
  });
};

export const createDocument = (owner, data = {}) =>
  models.Document.create({
    owner: owner._id,
    title: "Doc",
    originalFileName: "doc.txt",
    fileExtension: "txt",
    mimeType: "text/plain",
    fileSize: 1,
    storage: { url: "https://files.test/x", publicId: "x" },
    processingStatus: "ready",
    ...data,
  });

export const GOOD_TEXT = "The war ended in 1945 after six years. ".repeat(10);

export const upload = (user, content = GOOD_TEXT, { name = "notes.txt", type = "text/plain", title } = {}) => {
  const form = new FormData();
  if (title) form.append("title", title);
  form.append("document", new Blob([content], { type }), name);
  return request("POST", "/documents/upload", { user, form });
};

// back to "everything works" before each test
export const resetServices = () => {
  openai.embedded.length = 0;
  openai.calls = { rewrite: [], answer: [], title: [] };
  openai.reply = { rewrite: "Rewritten question?", answer: "The answer.", title: "A title" };
  openai.fail = {};
  pinecone.vectors.clear();
  pinecone.fail = {};
  pinecone.matches = [match("doc1", 0.9)];
  storage.files.clear();
  storage.fail = {};
  storage.onUpload = null;
  logs.length = 0;
  db.appUsage.clear();
};

const documentIds = { doc1: "64b000000000000000000001", doc2: "64b000000000000000000002" };

export const match = (name, score) => ({
  score,
  metadata: { documentId: documentIds[name], title: name, text: `text of ${name}` },
});

resetServices();

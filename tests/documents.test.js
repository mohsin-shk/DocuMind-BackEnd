import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  request, upload, createUser, db, openai, pinecone, storage, origin, resetServices,
} from "./helpers/testApp.js";

beforeEach(resetServices);

const sample = (name) => fs.readFileSync(new URL(`../${name}`, import.meta.url));
const PDF = "application/pdf";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const tempDir = path.join(os.tmpdir(), "documind-uploads");

const slots = (user) => user.aiUsage.documentsUploaded;
const documentsOf = (user) => [...db.documents.values()].filter((d) => String(d.owner) === String(user._id));
const remove = (user, id) => request("DELETE", `/documents/${id}`, { user });

/* ---------- Upload ---------- */

for (const [name, content, options] of [
  ["TXT", undefined, {}],
  ["PDF", sample("sample.pdf"), { name: "a.pdf", type: PDF }],
  ["DOCX", sample("sample.docx"), { name: "a.docx", type: DOCX }],
]) {
  test(`${name} upload is processed and becomes ready`, async () => {
    const user = await createUser();
    const { status, body } = await upload(user, content, options);

    assert.equal(status, 201);
    assert.equal(body.data.processingStatus, "ready");
    assert.equal(pinecone.vectors.size, body.data.chunkCount);
    assert.equal(slots(user), 1);
  });
}

test("a very long filename is accepted with a shortened title", async () => {
  const { status, body } = await upload(await createUser(), undefined, { name: `${"n".repeat(160)}.txt` });

  assert.equal(status, 201);
  assert.equal(body.data.title.length, 150);
});

for (const [name, content, options, status] of [
  ["over 5 MB", Buffer.alloc(6 * 1024 * 1024, 97), {}, 413],
  ["of the wrong type", undefined, { name: "a.png", type: "image/png" }, 400],
  ["that is a damaged PDF", "not a pdf", { name: "a.pdf", type: PDF }, 422],
  ["with almost no text", "too short", {}, 422],
]) {
  test(`a file ${name} returns ${status}`, async () => {
    const response = await upload(await createUser(), content, options);

    assert.equal(response.status, status);
    assert.equal(response.body.errorId, undefined);
  });
}

/* ---------- Large documents ---------- */

test("a large document is stored completely, with every chunk in order", async () => {
  const text = Array.from({ length: 60_000 }, (_, i) => `Sentence number ${i} of the long report.`).join(" ");
  const user = await createUser();
  const { status, body } = await upload(user, text);

  assert.equal(status, 201);
  assert.ok(body.data.chunkCount > 2048, `only ${body.data.chunkCount} chunks`);
  assert.equal(pinecone.vectors.size, body.data.chunkCount);

  const { _id, chunkCount } = body.data;
  for (const index of [0, 99, 100, chunkCount - 1]) {
    assert.equal(pinecone.vectors.get(`${_id}_${index}`).metadata.text, openai.embedded.at(index));
  }

  assert.equal((await remove(user, _id)).status, 200);
  assert.equal(pinecone.vectors.size, 0);
});

test("chunks from a half-finished upload are removed with the document", async () => {
  const user = await createUser();
  pinecone.vectors.set("another-document_0", {});
  pinecone.fail.upsertAfter = 50;
  const response = await upload(user, "A sentence about the long report. ".repeat(8000));

  assert.equal(response.status, 500);
  assert.ok(pinecone.vectors.size > 1, "some chunks were stored before the failure");

  const [document] = documentsOf(user);
  assert.equal((await remove(user, document._id)).status, 200);
  assert.deepEqual([...pinecone.vectors.keys()], ["another-document_0"]);
});

/* ---------- Upload limit ---------- */

test("a failed document keeps its slot until it is deleted", async () => {
  const user = await createUser();

  for (let round = 0; round < 3; round++) {
    await upload(user, "   ");
    assert.equal(slots(user), 1);
    await remove(user, documentsOf(user)[0]._id);
    assert.equal(slots(user), 0);
  }
});

test("failing uploads stop at the limit", async () => {
  const user = await createUser();
  let response;
  for (let i = 0; i < 6; i++) response = await upload(user, "   ");

  assert.equal(response.status, 403);
  assert.equal(documentsOf(user).length, 5);
});

test("the slot is returned when nothing was saved", async () => {
  const user = await createUser();
  storage.fail.upload = "down";

  assert.equal((await upload(user)).status, 500);
  assert.equal(slots(user), 0);
});

test("deleting the same document twice at once frees one slot", async () => {
  const user = await createUser();
  await upload(user);
  const { body } = await upload(user);
  await Promise.all([remove(user, body.data._id), remove(user, body.data._id)]);

  assert.equal(slots(user), 1);
});

/* ---------- Deleting ---------- */

test("deleting removes the vectors, the file and the record", async () => {
  const user = await createUser();
  const { body } = await upload(user);

  assert.equal((await remove(user, body.data._id)).status, 200);
  assert.equal(pinecone.vectors.size, 0);
  assert.equal(storage.files.size, 0);
  assert.equal(documentsOf(user).length, 0);
});

test("if Pinecone fails, everything is kept and deleting again works", async () => {
  const user = await createUser();
  const { body } = await upload(user);
  pinecone.fail.delete = "down";

  assert.equal((await remove(user, body.data._id)).status, 500);
  assert.equal(documentsOf(user)[0].processingStatus, "ready");
  assert.equal(storage.files.size, 1);
  assert.equal(slots(user), 1);

  pinecone.fail = {};
  assert.equal((await remove(user, body.data._id)).status, 200);
  assert.equal(slots(user), 0);
});

test("if Cloudinary fails, the document is marked failed and deleting again works", async () => {
  const user = await createUser();
  const { body } = await upload(user);
  storage.fail.destroy = "down";

  assert.equal((await remove(user, body.data._id)).status, 500);
  // its vectors are already gone, so it must not be used in a new chat
  assert.equal(documentsOf(user)[0].processingStatus, "failed");
  assert.equal(slots(user), 1);

  storage.fail = {};
  assert.equal((await remove(user, body.data._id)).status, 200);
  assert.equal(documentsOf(user).length, 0);
});

test("a user cannot delete someone else's document", async () => {
  const owner = await createUser();
  const { body } = await upload(owner);

  assert.equal((await remove(await createUser(), body.data._id)).status, 404);
  assert.equal(documentsOf(owner).length, 1);
});

/* ---------- Temp files ---------- */

test("temp files are never public and always cleaned up", async () => {
  const before = fs.readdirSync(tempDir).length;
  let publicStatus;
  storage.onUpload = async (file) => {
    publicStatus = (await fetch(`${origin}/temp/${path.basename(file)}`)).status;
  };

  await upload(await createUser());
  assert.equal(publicStatus, 404);

  await upload(await createUser(), "   "); // processing fails
  await upload(await createUser(), undefined, { title: "t".repeat(101) }); // validation fails
  await upload(await createUser({ aiUsage: { documentsUploaded: 5 } })); // over the limit
  storage.fail.upload = "down";
  await upload(await createUser());

  assert.equal(fs.readdirSync(tempDir).length, before);
});

test("internal errors are not stored on the document", async () => {
  const user = await createUser();
  openai.fail.embedding = "Incorrect API key provided: sk-secret";
  await upload(user);

  assert.equal(documentsOf(user)[0].processingStatus, "failed");
  assert.doesNotMatch(documentsOf(user)[0].processingError, /sk-secret/);
});

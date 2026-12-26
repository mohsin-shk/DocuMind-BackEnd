/*
========================================
FAKE MODEL
----------------------------------------
Replaces a Mongoose model's database calls with an
in-memory Map, so tests need no MongoDB. Schema
defaults and validation are still the real ones.
Supports only the operators this app uses.
========================================
*/

const same = (a, b) => String(a) === String(b);

const matchesValue = (actual, expected) => {
  if (expected === null || typeof expected !== "object" || expected._bsontype) {
    return same(actual, expected);
  }
  if ("$in" in expected) return expected.$in.some((value) => same(actual, value));
  if ("$lt" in expected) return actual < expected.$lt;
  if ("$gt" in expected) return actual > expected.$gt;
  throw new Error(`fakeModel: unsupported filter ${JSON.stringify(expected)}`);
};

const matches = (doc, filter = {}) =>
  Object.entries(filter).every(([path, expected]) =>
    path === "$or"
      ? expected.some((option) => matches(doc, option))
      : matchesValue(doc.get(path), expected)
  );

const applyUpdate = (doc, { $inc = {}, $set = {}, ...rest }) => {
  for (const [path, by] of Object.entries($inc)) doc.set(path, (doc.get(path) ?? 0) + by);
  for (const [path, value] of Object.entries({ ...$set, ...rest })) doc.set(path, value);
};

// imitates a Mongoose query: chainable, and can be awaited
const query = (run) => {
  let sortBy = null;
  let max = Infinity;

  const chain = {
    select: () => chain,
    lean: () => chain,
    populate: () => chain,
    sort: (spec) => { sortBy = Object.entries(spec)[0]; return chain; },
    limit: (count) => { max = count; return chain; },
    then: (resolve, reject) =>
      Promise.resolve()
        .then(() => {
          let result = run();
          if (Array.isArray(result)) {
            if (sortBy) {
              const [path, direction] = sortBy;
              result = [...result].sort((a, b) => (a.get(path) - b.get(path)) * direction);
            }
            result = result.slice(0, max);
          }
          return result;
        })
        .then(resolve, reject),
  };

  return chain;
};

export const fakeModel = (Model) => {
  const records = new Map();
  const all = (filter) => [...records.values()].filter((doc) => matches(doc, filter));
  const first = (filter) => all(filter)[0] ?? null;

  const update = (filter, changes, { upsert = false } = {}) => {
    let doc = first(filter);
    if (!doc && upsert) {
      doc = new Model(filter);
      records.set(String(doc._id), doc);
    }
    if (doc) applyUpdate(doc, changes);
    return doc;
  };

  Model.prototype.save = async function () {
    await this.validate();
    this.createdAt ??= new Date();
    records.set(String(this._id), this);
    return this;
  };

  Model.create = async (data) => new Model(data).save();
  Model.insertMany = async (list) => Promise.all(list.map((data) => new Model(data).save()));
  Model.find = (filter) => query(() => all(filter));
  Model.findOne = (filter) => query(() => first(filter));
  Model.findById = (id) => query(() => records.get(String(id)) ?? null);
  Model.exists = async (filter) => first(filter);
  Model.updateOne = async (...args) => update(...args);
  Model.findOneAndUpdate = async (...args) => update(...args);
  Model.findByIdAndUpdate = async (id, changes) => update({ _id: id }, changes);
  Model.findByIdAndDelete = async (id) => {
    const doc = records.get(String(id)) ?? null;
    records.delete(String(id));
    return doc;
  };

  return records;
};

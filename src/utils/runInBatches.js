/*
========================================
RUN IN BATCHES
----------------------------------------
OpenAI and Pinecone limit how much one request can
carry. This splits a long list into batches and runs
a few at a time: faster than one by one, without
flooding the API. Results keep the original order.
========================================
*/

const PARALLEL_BATCHES = 4;

const runInBatches = async (items, batchSize, handler) => {
  const batches = [];

  for (let i = 0; i < items.length; i += batchSize) {
    batches.push(items.slice(i, i + batchSize));
  }

  const results = [];

  for (let i = 0; i < batches.length; i += PARALLEL_BATCHES) {
    const group = batches.slice(i, i + PARALLEL_BATCHES);
    results.push(...(await Promise.all(group.map(handler))));
  }

  return results;
};

export { runInBatches };

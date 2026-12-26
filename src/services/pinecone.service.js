import { Pinecone } from "@pinecone-database/pinecone";
import { env } from "../configs/env.js";
import { ApiError } from "../utils/ApiError.js";
import { runInBatches } from "../utils/runInBatches.js";

// Pinecone allows 2 MB per request. One vector is about 35 KB
// (1,536 numbers + text), or 70 KB with a 3,072-number model.
const UPSERT_BATCH_SIZE = 25;

// Pinecone allows 1,000 IDs per delete request
const DELETE_BATCH_SIZE = 1000;

/*
========================================
INITIALIZE PINECONE CLIENT
========================================
*/

const pinecone = new Pinecone({
    apiKey: env.PINECONE_API_KEY,
});

/*
========================================
INITIALIZE INDEX
========================================
*/

const pineconeIndex = pinecone.index(env.PINECONE_INDEX_NAME);

/*
========================================
GENERATE USER NAMESPACE
========================================
*/

const generateNamespace = (ownerId) => {
    return `user-${ownerId}`;
};

/*
========================================
UPSERT DOCUMENT EMBEDDINGS
========================================
*/

const upsertDocumentEmbeddings = async ({ ownerId, documentId, title, embeddedChunks, }) => {
    /*
     ========================================
     VALIDATE INPUT
     ========================================
    */

    if (
        !ownerId ||
        !documentId ||
        !Array.isArray(
            embeddedChunks
        ) ||
        !embeddedChunks.length
    ) {
        throw new ApiError(
            400,
            "Invalid embedding payload"
        );
    }

    try {
        /*
        ========================================
        GENERATE NAMESPACE
        ========================================
        */
        const namespace = generateNamespace(ownerId);

        /*
        ========================================
        FORMAT VECTOR
        ========================================
        */
        const toVector = (chunk) => ({
            id: `${documentId}_${chunk.chunkIndex}`,

            values: Array.from(chunk.embedding),

            metadata: {
                documentId:
                    documentId.toString(),

                ownerId:
                    ownerId.toString(),

                chunkIndex:
                    chunk.chunkIndex,

                title,

                text: chunk.text,
            },
        });

        /*
        ========================================
        UPSERT VECTORS IN BATCHES
        ========================================
        */

        await runInBatches(
            embeddedChunks,
            UPSERT_BATCH_SIZE,
            (batch) =>
                pineconeIndex
                    .namespace(namespace)
                    .upsert({ records: batch.map(toVector) })
        );

        /*
        ========================================
        RETURN NAMESPACE
        ========================================
        */

        return {
            namespace,
            vectorCount: embeddedChunks.length,
        };


    } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(
            500,
            error.message || "Failed to store document embeddings"
        );
    }
}

/*
========================================
QUERY DOCUMENT EMBEDDINGS
========================================
*/

const queryDocumentEmbeddings = async ({ ownerId, queryEmbedding, topK = 5, documentIds = [], }) => {
    /*
    ========================================
    VALIDATE INPUT
    ========================================
    */

    if (
        !ownerId ||
        !queryEmbedding
    ) {
        throw new ApiError(
            400,
            "Invalid vector query payload"
        );
    }

    try {
        /*
        ========================================
        GENERATE NAMESPACE
        ========================================
        */

        const namespace = generateNamespace(ownerId);

        /*
        ========================================
        BUILD OPTIONAL FILTER
        ========================================
        */

        let filter = undefined;

        if (
            Array.isArray(documentIds) &&
            documentIds.length > 0
        ) {
            filter = {
                documentId: {
                    $in: documentIds.map(
                        (id) =>
                            id.toString()
                    ),
                },
            };
        }

        /*
        ========================================
        QUERY VECTORS
        ========================================
        */
        const response =
            await pineconeIndex
                .namespace(namespace)
                .query({
                    vector: queryEmbedding,
                    topK,
                    includeMetadata: true,
                    ...(filter && {
                        filter,
                    }),
                });

        /*
        ========================================
        RETURN MATCHES
        ========================================
        */
        return (
        response.matches || []
        );

    } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(
            500,
            error.message || "Failed to query document embeddings"
        );
    }
}

/*
========================================
DELETE DOCUMENT EMBEDDINGS
========================================
*/


const deleteDocumentEmbeddings = async ({ ownerId, documentId, chunkCount, }) => {
    /*
    ========================================
    VALIDATE INPUT
    ========================================
    */

    if (
        !ownerId ||
        !documentId ||
        !chunkCount
    ) {
        throw new ApiError(
            400,
            "Invalid vector deletion payload"
        );
    }
    try {
        /*
        ========================================
        GENERATE NAMESPACE
        ========================================
        */

        const namespace = generateNamespace(ownerId);

        /*
        ========================================
        GENERATE VECTOR IDS
        ========================================
        */

        const vectorIds =
            Array.from(
                { length: chunkCount },
                (_, index) =>
                    `${documentId}_${index}`
            );

        /*
        ========================================
        DELETE VECTORS IN BATCHES
        ========================================
        */

        await runInBatches(
            vectorIds,
            DELETE_BATCH_SIZE,
            (ids) =>
                pineconeIndex
                    .namespace(namespace)
                    .deleteMany({ ids })
        );

        return true;

    } catch (error) {
        if (error instanceof ApiError) throw error;

        // the user has no vectors at all, so there is nothing left to delete
        if (error.name === "PineconeNotFoundError") return true;

        throw new ApiError(
            500,
            error.message || "Failed to delete document embeddings"
        );
    }
}

export { upsertDocumentEmbeddings, queryDocumentEmbeddings, deleteDocumentEmbeddings,};
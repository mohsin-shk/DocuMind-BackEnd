import path from "path";
import { Document } from "../models/document.model.js";
import { ApiError } from "../utils/ApiError.js";
import { isSafeError } from "../utils/isSafeError.js";
import { uploadFileToCloudinary, deleteFileFromCloudinary } from "../configs/cloudinary.js";
import { extractText } from "../ai/extractText.js";
import { chunkText } from "../utils/chunkText.js";
import { generateEmbeddings } from "./embedding.service.js";
import { upsertDocumentEmbeddings,deleteDocumentEmbeddings } from "./pinecone.service.js";
import {checkAndIncrementDocumentUsage,decrementDocumentUsage,} from "./usage.service.js";

/*
========================================
UPLOAD DOCUMENT SERVICE
========================================
*/

const uploadDocument = async ({ uploadedFile, ownerId }) => {
  /*
========================================
VALIDATE INPUTS
========================================
*/

  if (!uploadedFile) {
    throw new ApiError(
      400,
      "Document file is required"
    );
  }

  if (!ownerId) {
    throw new ApiError(
      400,
      "Document owner is required"
    );
  }

  /*
 ========================================
 EXTRACT FILE METADATA
 ========================================
 */
  const originalFileName = uploadedFile.originalname;

  const fileExtension = path
    .extname(originalFileName)
    .replace(".", "")
    .toLowerCase();

  /*
  ========================================
  GENERATE DOCUMENT TITLE
  ========================================
  */

  // 150 is the title limit in document.model.js
  const documentTitle = path.parse(originalFileName).name.slice(0, 150);
  
  /*
    ========================================
    CHECK DOCUMENT LIMIT BEFORE ANYTHING
    ========================================
    */

  await checkAndIncrementDocumentUsage(ownerId);

  let cloudinaryResponse = null;
  let document = null

  try {
    /*
    ========================================
    UPLOAD FILE TO CLOUDINARY
    ========================================
    */
    cloudinaryResponse = await uploadFileToCloudinary(
      uploadedFile.path
    );

    if (!cloudinaryResponse?.secure_url || !cloudinaryResponse?.public_id) {
      throw new ApiError(
        500,
        "Failed to upload document"
      );
    }

    /*
    ========================================
    CREATE DOCUMENT RECORD
    ========================================
    */

     document = await Document.create({
      owner: ownerId,
      title: documentTitle,
      originalFileName,
      fileExtension,
      mimeType: uploadedFile.mimetype,
      fileSize: uploadedFile.size,
      storage: {
        provider: "cloudinary",
        url: cloudinaryResponse.secure_url || cloudinaryResponse.url,
        publicId: cloudinaryResponse.public_id,
      },
      processingStatus: "uploaded",
    })

    
    /*
    ========================================
    PROCESS DOCUMENT
    ========================================
    */
    await processDocument({
      documentId: document._id,

      localFilePath:
        uploadedFile.path,
    });

    /*
    ========================================
    FETCH UPDATED DOCUMENT
    ========================================
    */

    const processedDocument =
      await Document.findById(
        document._id
      );

    if (!processedDocument) {
      throw new ApiError(
        500,
        "Failed to fetch processed document"
      );
    }

    /*
    ========================================
    RETURN PROCESSED DOCUMENT
    ========================================
    */

    return processedDocument;

  } catch (error) {
    /*
    ========================================
    GIVE THE SLOT BACK ONLY IF NOTHING WAS SAVED
    ----------------------------------------
    Rule: one saved document = one slot.
    If processing failed, the document still exists
    (status "failed"), so it keeps its slot until
    the user deletes it.
    ========================================
    */
    if (!document) {
      await decrementDocumentUsage(ownerId);
    }

    /*
  ========================================
  CLEANUP CLOUDINARY FILE
  ========================================
  */

    if (
      cloudinaryResponse?.public_id && !document
    ) {
      await deleteFileFromCloudinary(
        cloudinaryResponse.public_id
      );
    }

    /*
    ========================================
    THROW ERROR
    ========================================
    */

    throw error;
  }

}


const processDocument = async ({ documentId, localFilePath, }) => {
  /*
  ========================================
  VALIDATE INPUT
  ========================================
  */

  if (
    !documentId ||
    !localFilePath
  ) {
    throw new ApiError(
      400,
      "Document ID and local file path are required"
    );
  }

  let document = null;

  try {

    /*
   ========================================
   FETCH DOCUMENT
   ========================================
   */

    document =
      await Document.findById(
        documentId
      );

    if (!document) {
      throw new ApiError(
        404,
        "Document not found"
      );
    }

    /*
    ========================================
    UPDATE STATUS → PROCESSING
    ========================================
    */

    document.processingStatus =
      "processing";

    document.processingError = "";

    await document.save();

    /*
    ========================================
    EXTRACT TEXT
    ========================================
    */

    const extractionResult =
      await extractText({
        mimeType:
          document.mimeType,

        filePath: localFilePath,
      });

    /*
    ========================================
    STORE EXTRACTED TEXT
    ========================================
    */

    document.extractedText = extractionResult.text;

    document.pageCount = extractionResult.metadata?.pageCount || 0;

    await document.save();

    /*
    ========================================
    CHUNK TEXT
    ========================================
    */

    const { chunks, metadata: chunkMetadata } = await chunkText({
      text: extractionResult.text,
    });

    /*
    ========================================
    GENERATE EMBEDDINGS
    ========================================
    */

    const embeddedChunks =
      await generateEmbeddings(
        chunks
      );
    
    
    /*
    ========================================
    SAVE THE CHUNK COUNT FIRST
    ----------------------------------------
    Vector IDs are built from this number. If storing
    stops halfway, deleting the document still knows
    which vectors to remove.
    ========================================
    */

    document.chunkCount =
      embeddedChunks.length;

    await document.save();

    /*
    ========================================
    STORE VECTORS IN PINECONE
    ========================================
    */

    const vectorResult =
      await upsertDocumentEmbeddings({
        ownerId:
          document.owner,

        documentId:
          document._id,

        title:
          document.title,

        embeddedChunks,
      });

    /*
   ========================================
   UPDATE DOCUMENT STATUS
   ========================================
   */

    document.processingStatus =
      "ready";

    document.vectorNamespace =
      vectorResult.namespace;

    document.processedAt =
      new Date();

    await document.save();

    /*
   ========================================
   RETURN DOCUMENT
   ========================================
   */

    return document;

  } catch (error) {

    /*
    ========================================
    UPDATE FAILURE STATUS
    ========================================
    */

    if (document) {
      document.processingStatus =
        "failed";

      // this field is sent to the frontend, so keep internal details out of it
      document.processingError = isSafeError(error)
        ? error.message
        : "Processing failed. Please delete this file and try again.";

      await document.save();
    }

    throw error;
  }

}

/*
========================================
GET USER DOCUMENTS
========================================
*/

const getUserDocuments = async (ownerId) => {
    if (!ownerId) {
        throw new ApiError(400, "Owner ID is required");
    }

    const documents = await Document.find({
        owner: ownerId,
        isDeleted: false,
    })
        .select("-extractedText") 
        .sort({ createdAt: -1 });

    return documents;
};

/*
========================================
GET SINGLE DOCUMENT
========================================
*/

const getDocument = async ({ ownerId, documentId }) => {
    if (!ownerId || !documentId) {
        throw new ApiError(400, "Owner ID and document ID are required");
    }

    const document = await Document.findOne({
        _id: documentId,
        owner: ownerId,
        isDeleted: false,
    }).select("-extractedText");

    if (!document) {
        throw new ApiError(404, "Document not found");
    }

    return document;
};

/*
========================================
DELETE DOCUMENT
========================================
*/

const deleteDocument = async ({ ownerId, documentId }) => {
    if (!ownerId || !documentId) {
        throw new ApiError(400, "Owner ID and document ID are required");
    }

    /*
    ========================================
    FETCH DOCUMENT
    ========================================
    */

    const document = await Document.findOne({
        _id: documentId,
        owner: ownerId,
        isDeleted: false,
    });

    if (!document) {
        throw new ApiError(404, "Document not found");
    }

    /*
    ========================================
    DELETE VECTORS FROM PINECONE
    ----------------------------------------
    The record is deleted last: it holds the only
    reference to the vectors and the file. If a step
    fails we stop, so the user can delete again.
    ========================================
    */

    if (document.chunkCount > 0) {
        await deleteDocumentEmbeddings({
            ownerId,
            documentId,
            chunkCount: document.chunkCount,
        });
    }

    /*
    ========================================
    DELETE FROM CLOUDINARY
    ========================================
    */

    try {
        await deleteFileFromCloudinary(document.storage?.publicId);
    } catch (error) {
        // the vectors are already gone, so this document can't be used in chats
        document.processingStatus = "failed";
        document.processingError = "This document was only partly deleted. Please delete it again.";
        await document.save();

        throw error;
    }

    /*
    ========================================
    HARD DELETE DOCUMENT RECORD
    ========================================
    */

    const deletedDocument =
      await Document.findByIdAndDelete(document._id);

    /*
    ========================================
    FREE THE SLOT
    ----------------------------------------
    If two delete requests run at once, only one gets
    the document back, so the slot is freed only once.
    ========================================
    */

    if (deletedDocument) {
      await decrementDocumentUsage(ownerId);
    }

    return document;
};


export { uploadDocument, getUserDocuments ,getDocument,deleteDocument, };
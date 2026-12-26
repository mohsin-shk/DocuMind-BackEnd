import mammoth from "mammoth";
import { ApiError } from "../../utils/ApiError.js";

/*
========================================
DOCX TEXT EXTRACTOR
========================================
*/

const extractTextFromDOCX = async (filePath) => {
  try {
    /*
    ========================================
    EXTRACT RAW TEXT
    ========================================
    */
    const result = await mammoth.extractRawText({
        path: filePath,
    });

    /*
    ========================================
    NORMALIZE TEXT
    ========================================
    */

    const extractedText = result.value?.replace(/\s+/g, " ")?.trim();

    /*
    ========================================
    VALIDATE EXTRACTION
    ========================================
    */

    if (!extractedText) {
      throw new ApiError(
        400,
        "No extractable text found in DOCX"
      );
    }

    /*
    ========================================
    RETURN RESULT
    ========================================
    */

    return {
      text: extractedText,
      metadata: {},
    };
  } catch (error) {
    if (error instanceof ApiError) throw error;

    console.warn("DOCX extraction failed:", error.message);
    throw new ApiError(
      422,
      "This DOCX file could not be read. It may be damaged."
    );
  }
};

export { extractTextFromDOCX };
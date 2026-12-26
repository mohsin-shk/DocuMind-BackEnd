import crypto from "crypto";
import multer from "multer";
import { isSafeError } from "../utils/isSafeError.js";

const errorHandler = (err, req, res, next) => {
  // response already started: Express has to close it
  if (res.headersSent) return next(err);

    /*
  ========================================
  MONGODB DUPLICATE KEY ERROR
  ========================================
  */

  if (err.code === 11000) {
    const duplicateField = Object.keys(
      err.keyValue
    )[0];

    const duplicateValue =
      err.keyValue[duplicateField];

    return res.status(409).json({
      success: false,
      message: `${duplicateField} already exists`,
      field: duplicateField,
      value: duplicateValue,
    });
  }

  const stack =
    process.env.NODE_ENV === "development"
      ? err.stack
      : null;

  /*
  ========================================
  FILE UPLOAD ERROR
  ========================================
  */

  if (err instanceof multer.MulterError) {
    const isTooLarge = err.code === "LIMIT_FILE_SIZE";

    return res.status(isTooLarge ? 413 : 400).json({
      success: false,
      message: isTooLarge
        ? "File is too large. The maximum size is 5 MB."
        : "Invalid file upload",
      errors: [],
      stack,
    });
  }

  /*
  ========================================
  EXPECTED ERROR — show the message
  ========================================
  */

  if (isSafeError(err)) {
    return res.status(err.statusCode).json({
      success: false,
      message: err.message,
      errors: err.errors || [],
      stack,
    });
  }

  /*
  ========================================
  UNEXPECTED ERROR — log it, hide the details
  ----------------------------------------
  The user gets an ID. Search the server logs for
  the same ID to find the full error.
  ========================================
  */

  const errorId = crypto.randomUUID().slice(0, 8);

  console.error(
    `[${errorId}] ${req.method} ${req.originalUrl} user=${req.user?._id ?? "none"}`,
    err
  );

  return res.status(500).json({
    success: false,
    message: `Something went wrong. Please try again. (Error ID: ${errorId})`,
    errorId,
    errors: [],
    stack,
  });
};

export { errorHandler };
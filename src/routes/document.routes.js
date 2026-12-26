import { Router } from "express";
import { requireAuth } from "../middlewares/auth.middleware.js";
import { documentUploadMiddleware, removeTempFileOnError, } from "../middlewares/upload.middleware.js";
import { uploadDocumentController, getUserDocumentsController, getDocumentController, deleteDocumentController, } from "../controllers/document.controller.js";
import { validate } from "../middlewares/validate.middleware.js";
import { documentIdParamsSchema, uploadDocumentSchema } from "../validators/document.validator.js";
import {
    documentUploadLimiter,
    readLimiter,
    deleteLimiter,
} from "../middlewares/rateLimit.middleware.js";
const router = Router();

// must run before the limiters: they count per user
router.use(requireAuth);

/*
========================================
UPLOAD DOCUMENT
========================================
*/

router.post(
    "/upload",
    documentUploadLimiter,
    documentUploadMiddleware.single(
        "document"
    ),
    validate(uploadDocumentSchema, "body"),
    uploadDocumentController,
    removeTempFileOnError
);


router.get(
    "/",
    readLimiter,
    getUserDocumentsController
);

router.get(
    "/:documentId",
    readLimiter,
    validate(
        documentIdParamsSchema,
        "params"
    ),
    getDocumentController
);

router.delete(
    "/:documentId",
    deleteLimiter,
    validate(
        documentIdParamsSchema,
        "params"
    ),
    deleteDocumentController
);


export default router;
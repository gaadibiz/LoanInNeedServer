const express = require("express");
const router = express.Router();

const {
  submitDocumentVerification,
  getVerificationStatus,
} = require("../controllers/documentVerificationController");

const { authenticate } = require("../middleware/authMiddleware");
const upload = require("../middleware/uploadMiddleware");

const handleUpload = (uploadMiddleware) => (req, res, next) => {
  uploadMiddleware(req, res, (err) => {
    if (!err) return next();
    const message =
      err.code === "LIMIT_FILE_SIZE"
        ? `File size is too large. Maximum allowed size is ${process.env.MAX_UPLOAD_SIZE_MB || 10}MB.`
        : err.message || "Document upload failed";
    return res.status(400).json({
      success: false,
      status: "error",
      message,
      error: message,
      code: err.code || "UPLOAD_VALIDATION_ERROR",
    });
  });
};

/**
 * @route POST /api/document/submit
 * @desc Submit KYC Documents (bulk)
 * @access Private
 */
router.post(
  "/submit",
  authenticate,
  handleUpload(
    upload.fields([
      { name: "salarySlips", maxCount: 5 },
      { name: "bankStatements", maxCount: 5 },
      { name: "selfie", maxCount: 1 },
    ])
  ),
  submitDocumentVerification
);

const { uploadDocument } = require("../controllers/documentVerificationController");

/**
 * @route POST /api/document/upload/:type
 * @desc Upload a single document by type (e.g., AADHAAR, PAN)
 * @access Private
 */
router.post(
  "/upload/:type",
  authenticate,
  handleUpload(upload.single("file")),
  uploadDocument
);

/**
 * @route GET /api/document/status
 * @desc Get document verification status
 * @access Private
 */
router.get("/status", authenticate, getVerificationStatus);

module.exports = router;

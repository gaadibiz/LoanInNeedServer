const DocumentVerificationService = require("../services/documentService");

exports.submitDocumentVerification = async (req, res) => {
  try {
    const userId = req.user.id;
    const files = req.files;

    const result = await DocumentVerificationService.submitDocuments(userId, files);

    res.status(200).json(result);
  } catch (err) {
    console.error("Document Submit Error:", err.message);
    const message = err.message || "Document upload failed";
    res.status(err.statusCode || 500).json({
      success: false,
      status: "error",
      message,
      error: message,
      ...(err.code ? { code: err.code } : {}),
    });
  }
};

exports.uploadDocument = async (req, res) => {
  try {
    const userId = req.user.id;
    const file = req.file;
    const { type } = req.params;

    if (!file) {
      return res.status(400).json({
        success: false,
        status: "error",
        message: "No file uploaded",
        error: "No file uploaded",
      });
    }
    console.log(
      type,
      "----->"
    )

    const result = await DocumentVerificationService.uploadDocument(userId, file, type);

    res.status(200).json({
      success: true,
      message: `${type} uploaded successfully`,
      document: result
    });
  } catch (err) {
    console.error("Single Document Upload Error:", err.message);
    const message = err.message || "Document upload failed";
    res.status(err.statusCode || 500).json({
      success: false,
      status: "error",
      message,
      error: message,
      ...(err.code ? { code: err.code } : {}),
    });
  }
};

exports.getVerificationStatus = async (req, res) => {
  try {
    const userId = req.user.id;

    const result = await DocumentVerificationService.getDocumentStatus(userId);

    res.status(200).json(result);
  } catch (err) {
    res.status(500).json({ message: "Failed to fetch verification status" });
  }
};

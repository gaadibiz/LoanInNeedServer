const express = require('express');
const router = express.Router();
const finnauxController = require('../controllers/finnauxController');
const { verifyApiKey, verifyFinnauxWebhookAuth } = require('../middleware/apiKeyAuth');
const { protect } = require('../middleware/authMiddleware');

// Manually trigger Finnaux push
router.post('/applications/:applicationId/trigger', verifyApiKey, finnauxController.triggerFinnauxIntegration);

// Fetch raw payloads (request/response) for Finnaux jobs within a date range
router.get('/applications/get-loan-applications', verifyApiKey, finnauxController.getFinnauxRawPayloads);
router.get('/applications/get-loan-applications/:id', verifyApiKey, finnauxController.getFinnauxRawPayloads);
router.get('/applications/get-loan-applications-documents', verifyApiKey, finnauxController.getFinnauxUserDocuments);

// An endpoint for Finnaux to update the status of the loan application (using loanApplicationId from the rawRequest payload)
router.put('/applications/update-status/:id', verifyApiKey, finnauxController.updateLoanStatusFromFinnaux);

// Update PENDING loan application status when changed in CRM (landmark_erp_api)
router.put('/applications/crm-status/:id', verifyFinnauxWebhookAuth, finnauxController.updatePendingApplicationStatusFromCrm);

// Create new User + KYC + Documents + LoanApplication when a new CRM action item is created with all 4 docs
router.post('/applications/create-from-crm', verifyFinnauxWebhookAuth, finnauxController.createApplicationFromCrm);

// Real-time outbound webhook from Finnaux (19-field Loan Closer / Write-Off / Settlement / Live updates)
router.post('/webhook/loan-update', verifyFinnauxWebhookAuth, finnauxController.handleFinnauxLoanWebhook);
router.put('/webhook/loan-update', verifyFinnauxWebhookAuth, finnauxController.handleFinnauxLoanWebhook);

// Pull sync & query endpoints for Finnaux Get_CompleteDetail_ForNaveen
router.post('/loans/sync', verifyFinnauxWebhookAuth, finnauxController.syncFinnauxLoans);
router.post('/loans/sync-active', protect, finnauxController.syncActiveAndPartiallyPaidLoansFromFinnaux);
router.post('/applications/batch-details', verifyFinnauxWebhookAuth, finnauxController.getBatchApplicationsWithoutDocuments);
router.get('/loans/details', verifyApiKey, finnauxController.getFinnauxLoanDetails);
router.get('/loans/details/:id', verifyApiKey, finnauxController.getFinnauxLoanDetailById);

module.exports = router;

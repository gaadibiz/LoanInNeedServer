const express = require('express');
const router = express.Router();
const finnauxController = require('../controllers/finnauxController');
const { verifyApiKey, verifyWebhookAuth } = require('../middleware/apiKeyAuth');

// Real-time Webhook endpoint for Finnaux events (loan.create, loan.update, payment.update)
router.post('/webhook', verifyWebhookAuth, finnauxController.handleFinnauxWebhook);

// Manually trigger Finnaux push
router.post('/applications/:applicationId/trigger', verifyApiKey, finnauxController.triggerFinnauxIntegration);

// Fetch raw payloads (request/response) for Finnaux jobs within a date range
router.get('/applications/get-loan-applications', verifyApiKey, finnauxController.getFinnauxRawPayloads);
router.get('/applications/get-loan-applications/:id', verifyApiKey, finnauxController.getFinnauxRawPayloads);
router.get('/applications/get-loan-applications-documents', verifyApiKey, finnauxController.getFinnauxUserDocuments);

// An endpoint for Finnaux to update the status of the loan application (using loanApplicationId from the rawRequest payload)
router.put('/applications/update-status/:id', verifyApiKey, finnauxController.updateLoanStatusFromFinnaux);

// Fetch complete loan details directly from Finnaux Get_CompleteDetail_ForNaveen API
router.post('/loan-details/fetch', verifyApiKey, finnauxController.fetchFinnauxLoanDetailsController);

// Sync complete loan details from Finnaux Get_CompleteDetail_ForNaveen -> DB + Landmark ERP (Bumchum)
router.post('/loan-details/sync', verifyApiKey, finnauxController.syncFinnauxLoansController);

module.exports = router;

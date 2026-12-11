const express = require('express');
const router = express.Router();
const userController = require('../controllers/userController');
const { authenticate } = require('../middleware/authMiddleware');
const { botProtection } = require('../middleware/botProtection');
const { loginLimiter, otpVerifyLimiter } = require('../middleware/authRateLimiters');

// Registration now requires JWT authentication
router.post('/register', authenticate, userController.registerUser);
router.put('/profile', authenticate, userController.registerUser); // Alias for update

// Login (OTP-based) - Protected against bot calls
router.post('/login', botProtection, userController.loginUser);
router.post('/admin-login', loginLimiter, userController.loginAdmin); // ✅ New Admin Login

// Protected route
router.get('/me', authenticate, userController.getProfile);

// Complete profile with all KYC details
router.get('/profile/complete', authenticate, userController.getCompleteProfile);
router.get('/dashboard', authenticate, userController.getCompleteProfile);

// Location routes
router.post('/location', authenticate, userController.submitLocation);
router.get('/location', authenticate, userController.getLocation);

// Email verification routes for authenticated user
router.post('/email/request-otp', authenticate, userController.requestEmailOtp);
router.post('/email/verify-otp', authenticate, otpVerifyLimiter, userController.verifyEmailOtp);

module.exports = router;

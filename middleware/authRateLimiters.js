// middleware/authRateLimiters.js
// Brute-force protection for OTP verification, password logins and public signup.
// Note: counters are in-memory per cluster worker.
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

const skipInTests = (req) =>
  process.env.NODE_ENV === 'test' && !req.headers['x-enforce-auth-limiter'];

const normalizePhone = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);

// Max wrong/any OTP verify attempts per phone (stops guessing the 6-digit code).
const otpVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: parseInt(process.env.OTP_VERIFY_MAX_ATTEMPTS) || 10,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInTests,
  keyGenerator: (req) => {
    const phone = normalizePhone(req.body?.phone);
    return phone ? `otp-verify:${phone}` : `otp-verify-ip:${ipKeyGenerator(req.ip)}`;
  },
  message: { success: false, message: 'Too many OTP attempts. Please try again after 15 minutes.' },
});

// Password / OTP logins and password reset: per IP.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: parseInt(process.env.LOGIN_MAX_ATTEMPTS) || 10,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInTests,
  message: { success: false, message: 'Too many attempts. Please try again after 15 minutes.' },
});

// Public, unauthenticated signup used by the campaign landing page: per IP.
const publicSignupLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: parseInt(process.env.PUBLIC_SIGNUP_MAX_REQUESTS) || 20,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInTests,
  message: { success: false, message: 'Too many requests. Please try again later.' },
});

module.exports = { otpVerifyLimiter, loginLimiter, publicSignupLimiter };

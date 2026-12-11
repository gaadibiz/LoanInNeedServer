const { UnauthorizedError } = require('../GlobalExceptionHandler/exception');
const logger = require('../utils/logger');

const verifyApiKey = (req, res, next) => {
    const authHeader = req.headers.authorization;
    
    if (!authHeader || !authHeader.startsWith('Key ')) {
        logger.warn('Missing or invalid Authorization header for API Key route');
        throw new UnauthorizedError('Unauthorized: Missing or invalid API Key format. Expected "Key <your_api_key>"');
    }

    const apiKey = authHeader.split(' ')[1];
    const expectedKey = process.env.EXPORT_API_KEY;

    if (!expectedKey) {
        logger.error('EXPORT_API_KEY is not configured in environment variables');
        throw new Error('Server misconfiguration: API Key not set');
    }

    if (apiKey !== expectedKey) {
        logger.warn('Invalid API Key provided');
        throw new UnauthorizedError('Unauthorized: Invalid API Key');
    }

    next();
};

const extractApiKeyToken = (rawHeader) => {
    if (!rawHeader || typeof rawHeader !== 'string') return null;
    const trimmed = rawHeader.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('Key ')) return trimmed.slice(4).trim();
    if (trimmed.startsWith('Bearer ')) return trimmed.slice(7).trim();
    return trimmed;
};

/**
 * Middleware for Finnaux inbound webhooks & sync endpoints.
 * Accepts either `x-api-key: Key <token>` or `Authorization: Key <token>`
 * (or raw token) matching FINNAUX_WEBHOOK_KEY / EXPORT_API_KEY.
 */
const verifyFinnauxWebhookAuth = (req, res, next) => {
    const rawHeader = req.headers['x-api-key'] || req.headers.authorization;
    const token = extractApiKeyToken(rawHeader);
    const expectedKey = extractApiKeyToken(
        process.env.FINNAUX_WEBHOOK_KEY
        || process.env.FINNAUX_LOAN_DETAIL_API_KEY
        || process.env.EXPORT_API_KEY
    );

    if (!expectedKey) {
        logger.error('FINNAUX_WEBHOOK_KEY / EXPORT_API_KEY is not configured in environment variables');
        throw new Error('Server misconfiguration: Finnaux webhook API Key not set');
    }

    if (!token || token !== expectedKey) {
        logger.warn('Missing or invalid Finnaux webhook API Key');
        return res.status(401).json({
            success: false,
            message: 'Unauthorized: Missing or invalid API Key (expected x-api-key or Authorization header)'
        });
    }

    next();
};

module.exports = { verifyApiKey, verifyFinnauxWebhookAuth };

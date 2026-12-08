import logger from '../lib/logger.js';
import { ERROR_CODE, sendError } from '../lib/response-shapes.js';

/**
 * A body the client sent wrong (malformed JSON, too large, bad charset) is the
 * client's error. It used to fall through to the global handler: answered 400
 * with code SERVER_ERROR, logged as an unhandled fault and sent to Sentry.
 * The `type` values are the ones body-parser sets on its errors.
 */
const BODY_ERRORS = Object.freeze({
    'entity.parse.failed': 'The request body is not valid JSON.',
    'entity.too.large': 'The request body is too large.',
    'entity.verify.failed': 'The request body could not be verified.',
    'charset.unsupported': 'The request body uses an unsupported character set.',
    'encoding.unsupported': 'The request body uses an unsupported encoding.',
    'request.aborted': 'The request was aborted before its body arrived.',
    'request.size.invalid': 'The request body did not match its declared length.',
});

export function bodyErrorHandler(err, req, res, next) {
    const message = BODY_ERRORS[err?.type];
    if (!message || res.headersSent) return next(err);
    logger.warn({ type: err.type, path: req.path, method: req.method, requestId: req.id }, 'Rejected request body');
    const status = err.status >= 400 && err.status < 500 ? err.status : 400;
    sendError(res, status, message, { code: ERROR_CODE.VALIDATION, extra: { requestId: req.id } });
}

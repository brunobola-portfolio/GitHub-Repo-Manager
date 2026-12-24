// SPDX-License-Identifier: Apache-2.0
// Copyright 2025-2026 BolaLabs Licensed under the Apache License 2.0.
/*
 * At-rest protection for the signing secret of a personal webhook URL.
 *
 * It uses the session-field helpers, not encryptCredentials directly: they keep
 * the decrypted value in memory, so the key derivation (~200 ms, synchronous)
 * runs once per secret and not on every delivery.
 */
import db from '../db.js';
import logger from './logger.js';
import { encryptSessionField, decryptSessionField } from './credential-encryption.js';

// Secrets are 64 hex characters, so the version prefix of a ciphertext can
// never be the start of a plaintext one.
const isSealed = (stored) => stored.startsWith('v2:');

/** Encrypt a new secret. Throws when no encryption key is configured. */
export const sealIngestSecret = (secret) => encryptSessionField(secret);

/**
 * The signing secret of a webhook_ingest_tokens row, or null when it cannot be
 * decrypted (then no signature passes and the user generates a new URL).
 * Rows written before secrets were encrypted are upgraded on first use.
 */
export function openIngestSecret({ id, secret }) {
    if (isSealed(secret)) {
        try {
            return decryptSessionField(secret);
        } catch (err) {
            logger.warn({ err: err?.message, tokenId: id }, 'webhook ingest secret could not be decrypted');
            return null;
        }
    }
    try {
        db.prepare('UPDATE webhook_ingest_tokens SET secret = ? WHERE id = ?').run(encryptSessionField(secret), id);
    } catch (err) {
        logger.warn({ err: err?.message, tokenId: id }, 'webhook ingest secret could not be encrypted');
    }
    return secret;
}

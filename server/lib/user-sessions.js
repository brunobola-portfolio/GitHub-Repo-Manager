// SPDX-License-Identifier: Apache-2.0
// Copyright 2025-2026 BolaLabs Licensed under the Apache License 2.0.

import { promisify } from 'node:util';

/**
 * Sign a user out everywhere: destroy every stored session with their id.
 *
 * Goes through store.destroy() one session at a time so each id gets its
 * tombstone (lib/session-tombstones.js). A bulk delete would let a request
 * already in flight write its session back.
 *
 * @param {import('express-session').Store & { userSessionIds?: (userId: number) => string[] | Promise<string[]> }} store
 * @param {number} userId
 * @returns {Promise<number>} how many were destroyed
 */
export async function destroyUserSessions(store, userId) {
    const ids = store.userSessionIds
        ? await store.userSessionIds(userId)
        // MemoryStore (tests): an object of sessions keyed by id.
        : Object.entries(await promisify(store.all.bind(store))())
            .filter(([, session]) => session.userId === userId)
            .map(([id]) => id);
    const destroy = promisify(store.destroy.bind(store));
    for (const id of ids) await destroy(id);
    return ids.length;
}

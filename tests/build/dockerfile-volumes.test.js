// SPDX-License-Identifier: Apache-2.0
// Copyright 2025-2026 BolaLabs Licensed under the Apache License 2.0.
/*
 * Every named volume docker-compose mounts under the app must exist in the
 * image and belong to the user the container runs as.
 *
 * Docker seeds a new named volume from the image's content at that path. When
 * the image has no such directory the volume comes up owned by root, and the
 * non-root app cannot write to it. That is how DB_BACKUP_DIR on
 * /app/server/data-backups failed every daily backup: the error was swallowed
 * as a warning, so nothing showed it. The Docker workflow only runs on a tag,
 * hence this static check on every PR.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const DOCKERFILE = readFileSync('Dockerfile', 'utf8')
const COMPOSE = readFileSync('docker-compose.yml', 'utf8')

const WORKDIR = (DOCKERFILE.match(/^WORKDIR\s+(\S+)/m) || [])[1]

function namedVolumeTargets() {
    const targets = new Set()
    for (const m of COMPOSE.matchAll(/^\s*-\s*["']?([a-z][\w-]*):(\/app\/[^\s:"']+)/gim)) {
        targets.add(m[2])
    }
    return [...targets]
}

describe('Dockerfile prepares every named-volume mount point', () => {
    it('finds the app volumes in docker-compose.yml', () => {
        expect(namedVolumeTargets()).toEqual(expect.arrayContaining(['/app/server/data', '/app/server/data-backups']))
    })

    for (const target of namedVolumeTargets()) {
        it(`creates and chowns ${target} to node`, () => {
            const rel = target.startsWith(`${WORKDIR}/`) ? target.slice(WORKDIR.length + 1) : target
            const runs = DOCKERFILE.split(/\r?\n/).filter((l) => /^RUN\s/.test(l))
            const made = runs.some((l) => /mkdir -p/.test(l) && l.split(/\s+/).includes(rel) && /chown -R node:node/.test(l))
            expect(made, `Dockerfile must mkdir and chown ${rel}`).toBe(true)
        })
    }
})

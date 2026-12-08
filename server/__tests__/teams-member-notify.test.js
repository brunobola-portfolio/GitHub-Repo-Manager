// @vitest-environment node
/**
 * Adding a team member only emails people who signed in themselves.
 *
 * A team admin can add any GitHub login. The route used to copy that user's
 * public GitHub email into our database and send them mail from this domain,
 * with a team name the admin chose. Their placeholder row also took a
 * last_login of "now" by default and counted as an active user.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import request from 'supertest'
import express from 'express'

vi.mock('../db.js', async (importOriginal) => {
    const real = await importOriginal()
    const { default: Database } = await import('better-sqlite3')
    const mem = new Database(':memory:')
    real.initDB(mem)
    return { ...real, default: mem }
})

vi.mock('../middleware/auth.js', async (io) => ({
    ...(await io()),
    requireAuth: (req, _res, next) => {
        req.session = { userId: 1, userLogin: 'owner', user: { tier: 'enterprise' }, accessToken: 'tok' }
        next()
    },
}))

vi.mock('../lib/audit.js', () => ({ auditLog: vi.fn() }))
vi.mock('../lib/github-api.js', () => ({ githubApi: vi.fn() }))
vi.mock('../lib/team-notify.js', () => ({ notifyMemberAdded: vi.fn(async ({ email }) => ({ notified: Boolean(email) })) }))

let app
let db
let githubApi
let notifyMemberAdded

beforeAll(async () => {
    db = (await import('../db.js')).default
    ;({ githubApi } = await import('../lib/github-api.js'))
    ;({ notifyMemberAdded } = await import('../lib/team-notify.js'))
    const { default: router } = await import('../routes/teams.js')
    app = express()
    app.use(express.json())
    app.use((req, _res, next) => { req.log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() }; next() })
    app.use('/api/v1/teams', router)
})

beforeEach(() => {
    vi.clearAllMocks()
    db.exec('DELETE FROM team_members; DELETE FROM teams; DELETE FROM users;')
    db.prepare("INSERT INTO users (id, username, email) VALUES (1, 'owner', 'owner@example.com')").run()
    db.prepare("INSERT INTO teams (id, name, owner_id) VALUES (10, 'Core', 1)").run()
    db.prepare("INSERT INTO team_members (team_id, user_id, role) VALUES (10, 1, 'owner')").run()
})

describe('POST /teams/:id/members', () => {
    it('adds a GitHub user who never signed in without keeping or using their email', async () => {
        githubApi.mockResolvedValue({ data: { id: 42, login: 'stranger', avatar_url: 'a', email: 'stranger@example.com' } })

        const res = await request(app).post('/api/v1/teams/10/members').send({ username: 'stranger' })

        expect(res.status).toBe(201)
        expect(res.body.notified).toBe(false)
        expect(notifyMemberAdded).toHaveBeenCalledWith(expect.objectContaining({ email: null }))
        const row = db.prepare('SELECT email, last_login FROM users WHERE id = 42').get()
        expect(row).toEqual({ email: null, last_login: null })
    })

    it('emails a member who has signed in', async () => {
        db.prepare("INSERT INTO users (id, username, email, last_login) VALUES (7, 'colleague', 'c@example.com', datetime('now'))").run()

        const res = await request(app).post('/api/v1/teams/10/members').send({ username: 'colleague' })

        expect(res.status).toBe(201)
        expect(res.body.notified).toBe(true)
        expect(notifyMemberAdded).toHaveBeenCalledWith(expect.objectContaining({ email: 'c@example.com' }))
        expect(githubApi).not.toHaveBeenCalled()
    })

    it('does not email a placeholder a second team adds later', async () => {
        db.prepare("INSERT INTO users (id, username, email, last_login) VALUES (8, 'ghost', 'g@example.com', NULL)").run()

        await request(app).post('/api/v1/teams/10/members').send({ username: 'ghost' })

        expect(notifyMemberAdded).toHaveBeenCalledWith(expect.objectContaining({ email: null }))
    })
})

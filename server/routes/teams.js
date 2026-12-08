import express from 'express';
import db from '../db.js';
import { githubApi } from '../lib/github-api.js';
import { requireAuth, safeError, errorResponse } from '../middleware/auth.js';
import { teamCreateSchema, teamMemberSchema, teamRepoSchema } from '../lib/validators.js';
import { validateBody } from '../middleware/validate-request.js';
import { auditLog } from '../lib/audit.js';
import { getFeatures } from '../lib/feature-flags.js';
import { notifyMemberAdded } from '../lib/team-notify.js';

const router = express.Router();

// List my teams
router.get('/', requireAuth, (req, res) => {
    try {
        const teams = db.prepare(`
            SELECT t.*, tm.role,
            (SELECT COUNT(*) FROM team_members WHERE team_id = t.id) as member_count,
            (SELECT COUNT(*) FROM repo_assignments WHERE team_id = t.id) as repo_count
            FROM teams t
            JOIN team_members tm ON t.id = tm.team_id
            WHERE tm.user_id = ?
            ORDER BY t.created_at DESC
        `).all(req.session.userId);
        res.json(teams);
    } catch (error) {
        errorResponse(res, 500, safeError(error, 'Operation failed'));
    }
});

// Create a team
router.post('/', requireAuth, validateBody(teamCreateSchema), (req, res) => {
    const { name, description } = req.validatedBody;

    try {
        // Free tier is capped at teamsMax OWNED teams; Pro/Enterprise are uncapped.
        const flags = getFeatures(req.userTier || 'free');
        if (flags.teamsMax !== undefined && flags.teamsMax !== Infinity) {
            const owned = db.prepare('SELECT COUNT(*) as n FROM teams WHERE owner_id = ?').get(req.session.userId).n;
            if (owned >= flags.teamsMax) {
                return errorResponse(res, 403, `Team limit reached (${flags.teamsMax}). Delete a team you own to create another.`, 'tier_limit_exceeded');
            }
        }

        const result = db.transaction(() => {
            const insertTeam = db.prepare('INSERT INTO teams (name, description, owner_id) VALUES (?, ?, ?)');
            const info = insertTeam.run(name, description, req.session.userId);
            const teamId = info.lastInsertRowid;

            const insertMember = db.prepare('INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, ?)');
            insertMember.run(teamId, req.session.userId, 'owner');
            return teamId;
        })();

        auditLog(req, 'team.create', 'team', result, { name });
        res.status(201).json({ success: true, teamId: result });
    } catch (error) {
        errorResponse(res, 500, safeError(error, 'Operation failed'));
    }
});

// Update a team
router.put('/:id', requireAuth, validateBody(teamCreateSchema), (req, res) => {
    const { name, description } = req.validatedBody;
    const { id } = req.params;

    try {
        // Verify ownership/admin
        const membership = db.prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?').get(id, req.session.userId);
        if (!membership || membership.role === 'member') return errorResponse(res, 403, 'Admin access required', 'FORBIDDEN');

        const updateKey = db.prepare('UPDATE teams SET name = ?, description = ? WHERE id = ?');
        const info = updateKey.run(name, description, id);

        if (info.changes === 0) return errorResponse(res, 404, 'Team not found', 'NOT_FOUND');
        res.json({ success: true });
    } catch (error) {
        errorResponse(res, 500, safeError(error, 'Operation failed'));
    }
});

// Delete a team
router.delete('/:id', requireAuth, (req, res) => {
    const { id } = req.params;

    try {
        // Verify ownership (only owner can delete)
        const membership = db.prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?').get(id, req.session.userId);
        if (!membership || membership.role !== 'owner') return errorResponse(res, 403, 'Owner access required', 'FORBIDDEN');

        // Capture team name before deletion for audit log
        const team = db.prepare('SELECT name FROM teams WHERE id = ?').get(id);

        const result = db.transaction(() => {
            db.prepare('DELETE FROM team_members WHERE team_id = ?').run(id);
            db.prepare('DELETE FROM repo_assignments WHERE team_id = ?').run(id);
            const info = db.prepare('DELETE FROM teams WHERE id = ?').run(id);
            return info;
        })();

        if (result.changes === 0) return errorResponse(res, 404, 'Team not found', 'NOT_FOUND');
        auditLog(req, 'team.delete', 'team', id, { name: team?.name });
        res.json({ success: true });
    } catch (error) {
        errorResponse(res, 500, safeError(error, 'Operation failed'));
    }
});

// Get team details (members & repos)
router.get('/:id', requireAuth, (req, res) => {
    try {
        // Verify membership
        const membership = db.prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?').get(req.params.id, req.session.userId);
        if (!membership) return errorResponse(res, 403, 'Access denied', 'FORBIDDEN');

        const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(req.params.id);
        const members = db.prepare(`
            SELECT u.id, u.username, u.avatar_url, tm.role, tm.joined_at
            FROM team_members tm
            JOIN users u ON tm.user_id = u.id
            WHERE tm.team_id = ?
        `).all(req.params.id);

        const repos = db.prepare(`
            SELECT * FROM repo_assignments WHERE team_id = ?
        `).all(req.params.id);

        res.json({ team, members, repos, currentUserRole: membership.role });
    } catch (error) {
        errorResponse(res, 500, safeError(error, 'Operation failed'));
    }
});

// Add Member by Username
router.post('/:id/members', requireAuth, validateBody(teamMemberSchema), async (req, res) => {
    const { username } = req.validatedBody;

    try {
        // Check Admin/Owner permission
        const membership = db.prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?').get(req.params.id, req.session.userId);
        if (!membership || membership.role === 'member') return errorResponse(res, 403, 'Admin access required', 'FORBIDDEN');

        // Enforce tier teamMembersMax limit
        const userTier = req.session.user?.tier || req.userTier || 'free';
        const flags = getFeatures(userTier);
        const max = flags.teamMembersMax;
        const currentCount = db.prepare('SELECT COUNT(*) as n FROM team_members WHERE team_id = ?').get(req.params.id).n;
        if (max !== undefined && max !== Infinity && currentCount >= max) {
            return errorResponse(res, 403, `Team member limit reached (${max}). Upgrade to Enterprise for unlimited members.`, 'tier_limit_exceeded');
        }

        // Check if user exists in our local DB
        // If not, we could search GitHub and add to cache, but for now strict local check or partial add
        let user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);

        // Someone who never signed in gets a placeholder row: no email (we
        // have no consent to keep or use their public GitHub address) and no
        // last_login, which would otherwise default to now and count them as
        // an active user. Signing in fills both.
        if (!user) {
            try {
                const { data: ghUser } = await githubApi(`/users/${username}`, req.session.accessToken);
                db.prepare(`
                    INSERT INTO users (id, username, avatar_url, email, last_login)
                    VALUES (?, ?, ?, NULL, NULL)
                    ON CONFLICT(id) DO UPDATE SET username=excluded.username
                `).run(ghUser.id, ghUser.login, ghUser.avatar_url);
                user = { id: ghUser.id, username: ghUser.login, email: null, signed_in_at: null };
            } catch (e) {
                return errorResponse(res, 404, 'User not found on GitHub', 'USER_NOT_FOUND');
            }
        }

        // Add to team
        db.prepare(`
            INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'member')
        `).run(req.params.id, user.id);

        auditLog(req, 'team.member.add', 'team', req.params.id, { username, role: 'member' });

        // Notify the added user by email that they've joined the team.
        // Best-effort: notifyMemberAdded never throws — a missing email or a
        // delivery failure resolves to `notified: false` and is logged, it
        // never fails the member-add itself. There is no in-app notification
        // store today (see docs/architecture/teams.md), so email is the only
        // channel; the UI surfaces `notified` to tell the admin whether the
        // new member was actually told.
        const team = db.prepare('SELECT name FROM teams WHERE id = ?').get(req.params.id);
        // Only people who signed in themselves are emailed: a team admin
        // must not be able to send mail from this domain to any GitHub user.
        const { notified } = await notifyMemberAdded({
            email: user.signed_in_at ? user.email : null,
            username,
            teamName: team?.name || 'a team',
            addedByUsername: req.session.userLogin || req.session.user?.username || null,
        });

        res.status(201).json({ success: true, notified });
    } catch (error) {
        if (error.message.includes('UNIQUE constraint failed')) {
            return errorResponse(res, 400, 'User is already a member', 'DUPLICATE_MEMBER');
        }
        errorResponse(res, 500, safeError(error, 'Operation failed'));
    }
});

// Update Member Role
router.put('/:id/members/:userId', requireAuth, (req, res) => {
    const { role } = req.body;
    if (!['admin', 'member'].includes(role)) return errorResponse(res, 400, 'Invalid role', 'INVALID_ROLE');

    try {
        // Check requester permissions (must be owner or admin)
        const requester = db.prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?').get(req.params.id, req.session.userId);
        if (!requester || (requester.role !== 'owner' && requester.role !== 'admin')) {
            return errorResponse(res, 403, 'Permission denied', 'FORBIDDEN');
        }

        // Prevent changing owner's role
        const target = db.prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?').get(req.params.id, req.params.userId);
        if (target && target.role === 'owner') return errorResponse(res, 403, 'Cannot change owner role', 'FORBIDDEN');

        db.prepare('UPDATE team_members SET role = ? WHERE team_id = ? AND user_id = ?')
            .run(role, req.params.id, req.params.userId);

        res.json({ success: true });
    } catch (error) {
        errorResponse(res, 500, safeError(error, 'Operation failed'));
    }
});

// Remove Member
router.delete('/:id/members/:userId', requireAuth, (req, res) => {
    try {
        // Check requester permissions
        const requester = db.prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?').get(req.params.id, req.session.userId);
        if (!requester || (requester.role !== 'owner' && requester.role !== 'admin')) {
            return errorResponse(res, 403, 'Permission denied', 'FORBIDDEN');
        }

        // Prevent removing owner
        const target = db.prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?').get(req.params.id, req.params.userId);
        if (target && target.role === 'owner') return errorResponse(res, 403, 'Cannot remove owner', 'FORBIDDEN');

        // Check if removing self (leave team) vs removing others
        if (req.params.userId != req.session.userId) {
            if (requester.role === 'member') return errorResponse(res, 403, 'Cannot remove others', 'FORBIDDEN');
        }

        db.prepare('DELETE FROM team_members WHERE team_id = ? AND user_id = ?')
            .run(req.params.id, req.params.userId);

        auditLog(req, 'team.member.remove', 'team', req.params.id, { userId: req.params.userId });
        res.json({ success: true });
    } catch (error) {
        errorResponse(res, 500, safeError(error, 'Operation failed'));
    }
});

// Assign Repo to Team
router.post('/:id/repos', requireAuth, validateBody(teamRepoSchema), (req, res) => {
    const { repoFullName, repoId } = req.validatedBody;
    try {
        // Verify membership and admin/owner role
        const membership = db.prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?').get(req.params.id, req.session.userId);
        if (!membership) return errorResponse(res, 403, 'Access denied', 'FORBIDDEN');
        if (membership.role === 'member') return errorResponse(res, 403, 'Admin access required to assign repositories', 'FORBIDDEN');

        db.prepare(`
            INSERT INTO repo_assignments (team_id, repo_full_name, repo_id, assigned_by)
            VALUES (?, ?, ?, ?)
        `).run(req.params.id, repoFullName, repoId, req.session.userId);

        res.json({ success: true });
    } catch (error) {
        errorResponse(res, 500, safeError(error, 'Operation failed'));
    }
});

export default router;

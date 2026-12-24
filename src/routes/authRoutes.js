const express = require('express');
const router = express.Router();

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { randomUUID } = require('crypto');

const db = require('../db');

const authMiddleware = require('../middleware/authMiddleware');
const checkSubscription = require('../middleware/subscriptionMiddleware');
const requireFeature = require('../middleware/featureMiddleware');
const FEATURES = require('../config/features');
const { requireOrganization } = require('../middleware/authorizationMiddleware');
const userManagementGuard = [requireOrganization, checkSubscription, requireFeature(FEATURES.USER_MANAGEMENT)];
const {
    createSession,
    endSession,
    ensureAuthSessionSchema
} = require('../services/authSessionService');

const {
    authorizeRoles,
    normalizeRole
} = require('../middleware/authorizationMiddleware');

const {
    ROLE_ORDER,
    ROLE_LABELS,
    ROLE_DESCRIPTIONS,
    ROLE_PERMISSIONS,
    isKnownRole,
    canAssignRole,
    getAssignableRoles,
    getRolePermissions
} = require('../config/rolePermissions');

const {
    writeAuditEvent
} = require('../services/auditService');

function sameId(left, right) {
    return String(left || '').toLowerCase() ===
        String(right || '').toLowerCase();
}

function cleanText(value, maxLength) {
    const text = String(value || '').trim();
    return text ? text.slice(0, maxLength) : null;
}

function userSummary(user) {
    return {
        id:user.Id,
        organizationId:user.OrganizationId,
        fullName:user.FullName,
        email:user.Email,
        role:normalizeRole(user.Role),
        status:user.Status,
        memberId:user.MemberId || null
    };
}

async function getSetupSummary() {
    const result = await db.query(`
        SELECT
            (SELECT COUNT(*) FROM "Organizations") AS "OrganizationCount",
            (SELECT COUNT(*) FROM "AdminUsers") AS "UserCount",
            (
                SELECT COUNT(*)
                FROM "AdminUsers"
                WHERE "Status" = 'ACTIVE'
            ) AS "ActiveUserCount"
    `);

    const row = result.rows[0] || {};
    const organizationCount = Number(row.OrganizationCount || 0);
    const userCount = Number(row.UserCount || 0);
    const activeUserCount = Number(row.ActiveUserCount || 0);

    return {
        organizationCount,
        userCount,
        activeUserCount,
        setupRequired:userCount === 0
    };
}

router.get('/setup-status', async (req, res) => {
    try {
        const summary = await getSetupSummary();

        res.json({
            success:true,
            data:{
                ...summary,
                message: summary.setupRequired
                    ? 'First-run setup is required'
                    : 'Associa setup is already complete'
            }
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            success:false,
            message:'Unable to check setup status'
        });
    }
});

router.post('/bootstrap', async (req, res) => {
    try {
        const summary = await getSetupSummary();

        if (!summary.setupRequired) {
            return res.status(409).json({
                success:false,
                message:'Associa setup is already complete. Please login instead.'
            });
        }

        const organizationName = cleanText(req.body.OrganizationName || req.body.organizationName, 255);
        const shortName = cleanText(req.body.ShortName || req.body.shortName, 100);
        const organizationType = cleanText(req.body.OrganizationType || req.body.organizationType, 100) || 'Association';
        const fullName = cleanText(req.body.FullName || req.body.fullName, 200);
        const email = String(req.body.Email || req.body.email || '').trim().toLowerCase();
        const password = String(req.body.Password || req.body.password || '');

        if (!organizationName || !fullName || !email || !password) {
            return res.status(400).json({
                success:false,
                message:'Organization name, full name, email and password are required'
            });
        }

        if (password.length < 8) {
            return res.status(400).json({
                success:false,
                message:'Password must contain at least 8 characters'
            });
        }

        const output = await db.transaction(async tx => {
            const guard = await tx.query(`
                SELECT "Id"
FROM "AdminUsers"
LIMIT 1
FOR UPDATE
            `);

           if (guard.rows.length > 0) {
                const error = new Error('Associa setup is already complete. Please login instead.');
                error.statusCode = 409;
                throw error;
            }

            const passwordHash = await bcrypt.hash(password, 12);

            const orgResult = await tx.query(`
                INSERT INTO "Organizations"
                (
                    "Name",
                    "ShortName",
                    "OrganizationType",
                    "CreatedAt"
                )
                VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
                RETURNING "Id"
            `, [organizationName, shortName, organizationType]);

            const organizationId = orgResult.rows[0].Id;

            const userResult = await tx.query(`
                INSERT INTO "AdminUsers"
                (
                    "OrganizationId",
                    "FullName",
                    "Email",
                    "PasswordHash",
                    "Role",
                    "Status",
                    "CreatedAt"
                )
                VALUES ($1, $2, $3, $4, 'SUPER_ADMIN', 'ACTIVE', CURRENT_TIMESTAMP)
                RETURNING "Id"
            `, [organizationId, fullName, email, passwordHash]);

            return {
                organizationId,
                userId:userResult.rows[0].Id
            };
        });

        res.status(201).json({
            success:true,
            message:'First-run setup completed successfully. You can now login.',
            data:{
                organizationId:output.organizationId,
                userId:output.userId
            }
        });
    } catch (err) {
        console.error(err);
        res.status(err.statusCode || 500).json({
            success:false,
            message:err.message || 'Unable to complete first-run setup'
        });
    }
});

const DEMO_ORGANIZATION_SHORT_NAME = 'ASSOCIA-DEMO';
const DEMO_EMAIL = 'demo@demo.associa.app';

async function ensureDemoAccount() {
    return db.transaction(async tx => {
        let organization = await tx.query(`
            SELECT "Id", "Name" FROM "Organizations"
            WHERE "ShortName" = $1
            LIMIT 1
            FOR UPDATE
        `, [DEMO_ORGANIZATION_SHORT_NAME]);

        if (!organization.rows[0]) {
            organization = await tx.query(`
                INSERT INTO "Organizations" ("Name", "ShortName", "OrganizationType", "Status", "CreatedAt")
                VALUES ('Associa Demo Association', $1, 'Association', 'ACTIVE', CURRENT_TIMESTAMP)
                RETURNING "Id", "Name"
            `, [DEMO_ORGANIZATION_SHORT_NAME]);
        }

        const organizationId = organization.rows[0].Id;
        await tx.query(`
            INSERT INTO "AssociationSettings" ("OrganizationId", "AssociationName", "Slogan", "PrimaryColor", "AccentColor", "CreatedAt")
            VALUES ($1, 'Associa Demo Association', 'A fictional association for product exploration', '#0F4C81', '#008A5B', CURRENT_TIMESTAMP)
            ON CONFLICT ("OrganizationId") DO NOTHING
        `, [organizationId]);

        const memberCount = await tx.query(`SELECT COUNT(*) AS "Count" FROM "Members" WHERE "OrganizationId" = $1`, [organizationId]);
        if (Number(memberCount.rows[0].Count || 0) === 0) {
            const members = await tx.query(`
                INSERT INTO "Members" ("OrganizationId", "MemberNumber", "MemberNo", "FullName", "Surname", "FirstName", "Phone", "Email", "Status", "CreatedAt")
                VALUES
                    ($1, 'D001', 'D001', 'Amina Bello', 'Bello', 'Amina', '08000000001', 'amina@example.test', 'ACTIVE', CURRENT_TIMESTAMP),
                    ($1, 'D002', 'D002', 'Chidi Okafor', 'Okafor', 'Chidi', '08000000002', 'chidi@example.test', 'ACTIVE', CURRENT_TIMESTAMP),
                    ($1, 'D003', 'D003', 'Fatima Yusuf', 'Yusuf', 'Fatima', '08000000003', 'fatima@example.test', 'ACTIVE', CURRENT_TIMESTAMP)
                RETURNING "Id", "MemberNo"
            `, [organizationId]);
            const byNo = Object.fromEntries(members.rows.map(member => [member.MemberNo, member.Id]));
            await tx.query(`
                INSERT INTO "Obligations" ("OrganizationId", "MemberId", "AssignmentType", "ObligationType", "Description", "AmountDue", "Balance", "DueDate", "Status", "CreatedAt")
                VALUES
                    ($1, $2, 'INDIVIDUAL', 'DUES', '2026 Membership Dues', 25000, 25000, CURRENT_DATE + INTERVAL '30 days', 'UNPAID', CURRENT_TIMESTAMP),
                    ($1, $3, 'INDIVIDUAL', 'LEVY', 'Community Development Levy', 40000, 40000, CURRENT_DATE + INTERVAL '45 days', 'UNPAID', CURRENT_TIMESTAMP),
                    ($1, $4, 'INDIVIDUAL', 'DUES', '2026 Membership Dues', 25000, 25000, CURRENT_DATE + INTERVAL '30 days', 'UNPAID', CURRENT_TIMESTAMP)
            `, [organizationId, byNo.D001, byNo.D002, byNo.D003]);
            await tx.query(`
                INSERT INTO "Payments" ("OrganizationId", "MemberId", "Amount", "AmountPaid", "PaymentReference", "Reference", "PaymentDate", "PaymentMethod", "Description", "Status", "CreatedAt")
                VALUES ($1, $2, 15000, 15000, 'DEMO-001', 'DEMO-001', CURRENT_DATE - INTERVAL '5 days', 'Transfer', 'Sample membership payment', 'POSTED', CURRENT_TIMESTAMP)
            `, [organizationId, byNo.D001]);
        }

        let plan = await tx.query(`SELECT "Id" FROM "SubscriptionPlans" WHERE "PlanCode" = 'DEMO' LIMIT 1`);
        if (!plan.rows[0]) {
            plan = await tx.query(`
                INSERT INTO "SubscriptionPlans" ("PlanCode", "PlanName", "Description", "MonthlyPrice", "AnnualPrice", "IsActive", "CreatedAt")
                VALUES ('DEMO', 'Demo', 'Read-only public demonstration plan.', 0, 0, TRUE, CURRENT_TIMESTAMP)
                RETURNING "Id"
            `);
        }
        const planId = plan.rows[0].Id;
        await tx.query(`
            INSERT INTO "FeatureEntitlements" ("PlanId", "FeatureCode", "FeatureName", "IsEnabled", "CreatedAt")
            SELECT $1, code, code, TRUE, CURRENT_TIMESTAMP
            FROM unnest(ARRAY['MEMBERS','CAMPAIGNS','PAYMENTS','MEMBER_STATEMENTS','TREASURER_REPORTS','AUDIT_TRAIL']::text[]) AS code
            ON CONFLICT ("PlanId", "FeatureCode") DO NOTHING
        `, [planId]);
        const subscription = await tx.query(`SELECT "Id" FROM "OrganizationSubscriptions" WHERE "OrganizationId" = $1 AND "Status" = 'ACTIVE' LIMIT 1`, [organizationId]);
        if (!subscription.rows[0]) {
            await tx.query(`INSERT INTO "OrganizationSubscriptions" ("OrganizationId", "PlanId", "Status", "StartDate", "CreatedAt") VALUES ($1, $2, 'ACTIVE', CURRENT_DATE, CURRENT_TIMESTAMP)`, [organizationId, planId]);
        }

        let user = await tx.query(`SELECT "Id", "OrganizationId", "FullName", "Email", "Role", "Status", "MemberId" FROM "AdminUsers" WHERE LOWER("Email") = $1 LIMIT 1 FOR UPDATE`, [DEMO_EMAIL]);
        if (!user.rows[0]) {
            const passwordHash = await bcrypt.hash(randomUUID(), 12);
            user = await tx.query(`
                INSERT INTO "AdminUsers" ("OrganizationId", "FullName", "Email", "PasswordHash", "Role", "Status", "CreatedAt")
                VALUES ($1, 'Associa Demo Viewer', $2, $3, 'ADMIN', 'ACTIVE', CURRENT_TIMESTAMP)
                RETURNING "Id", "OrganizationId", "FullName", "Email", "Role", "Status", "MemberId"
            `, [organizationId, DEMO_EMAIL, passwordHash]);
        }
        await tx.query(`
            UPDATE "AdminUsers"
            SET "Role" = 'ADMIN', "Status" = 'ACTIVE', "UpdatedAt" = CURRENT_TIMESTAMP
            WHERE "Id" = $1
        `, [user.rows[0].Id]);
        user.rows[0].Role = 'ADMIN';
        user.rows[0].Status = 'ACTIVE';
        return user.rows[0];
    });
}

router.post('/demo-login', async (req, res) => {
    try {
        const user = await ensureDemoAccount();
        const sessionId = randomUUID();
        await ensureAuthSessionSchema();
        await db.transaction(async tx => createSession(tx, user.Id, sessionId));
        const token = jwt.sign({ id:user.Id, fullName:user.FullName, email:user.Email, role:normalizeRole(user.Role), organizationId:user.OrganizationId, sessionId, memberId:null, demo:true }, process.env.JWT_SECRET, { expiresIn:'2h' });
        res.json({ success:true, token, user:{ id:user.Id, fullName:user.FullName, email:user.Email, role:normalizeRole(user.Role), organizationId:user.OrganizationId, memberId:null, demo:true } });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success:false, message:'Unable to start the demo at this time.' });
    }
});
router.post('/login', async (req, res) => {
    try {
        const email = String(req.body.Email || req.body.email || '').trim().toLowerCase();
        const password = String(req.body.Password || req.body.password || '');

        if (!email || !password) {
            return res.status(400).json({
                success:false,
                message:'Email and password are required'
            });
        }

        const result = await db.query(`
            SELECT
                "Id",
                "OrganizationId",
                "FullName",
                "Email",
                "PasswordHash",
                "Role",
                "Status",
                "MemberId"
            FROM "AdminUsers"
            WHERE LOWER("Email") = $1
              AND "Status" = 'ACTIVE'
            LIMIT 1
        `, [email]);

        if (result.rows.length === 0) {
            return res.status(401).json({
                success:false,
                message:'Invalid email or password'
            });
        }

        const user = result.rows[0];
        const validPassword = await bcrypt.compare(password, user.PasswordHash);

        if (!validPassword) {
            return res.status(401).json({
                success:false,
                message:'Invalid email or password'
            });
        }

        const sessionId = randomUUID();

        await ensureAuthSessionSchema();

        await db.transaction(async tx => {
            await createSession(tx, user.Id, sessionId);
        });

        const token = jwt.sign(
            {
                id:user.Id,
                fullName:user.FullName,
                email:user.Email,
                role:normalizeRole(user.Role),
                organizationId:user.OrganizationId,
                sessionId,
                memberId:user.MemberId || null
            },
            process.env.JWT_SECRET,
            { expiresIn:'12h' }
        );

        res.json({
            success:true,
            token,
            user:{
                id:user.Id,
                fullName:user.FullName,
                email:user.Email,
                role:normalizeRole(user.Role),
                organizationId:user.OrganizationId,
                memberId:user.MemberId || null
            }
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            success:false,
            message:'Unable to sign in'
        });
    }
});

router.get('/me', authMiddleware, async (req, res) => {
    res.json({
        success:true,
        user:{
            ...req.user,
            permissions:getRolePermissions(req.user?.role)
        }
    });
});

router.post('/logout', authMiddleware, async (req, res) => {
    try {
        await endSession(req.user.id, req.user.sessionId);

        res.json({
            success:true,
            message:'You have been signed out.'
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            success:false,
            message:'Unable to sign out'
        });
    }
});

router.get('/roles', authMiddleware, authorizeRoles('SUPER_ADMIN', 'ADMIN'), async (req, res) => {
    const currentRole = normalizeRole(req.user?.role);

    res.json({
        success:true,
        data:{
            roles: ROLE_ORDER.map(role => ({
                Role:role,
                Label:ROLE_LABELS[role],
                Description:ROLE_DESCRIPTIONS[role],
                Permissions:ROLE_PERMISSIONS[role] || [],
                Assignable:canAssignRole(currentRole, role)
            })),
            assignableRoles:getAssignableRoles(currentRole),
            currentRole
        }
    });
});

router.post('/register', authMiddleware, authorizeRoles('SUPER_ADMIN', 'ADMIN'), ...userManagementGuard, async (req, res) => {
    try {
        const fullName = String(req.body.FullName || req.body.fullName || '').trim();
        const email = String(req.body.Email || req.body.email || '').trim().toLowerCase();
        const password = String(req.body.Password || req.body.password || '');
        const role = normalizeRole(req.body.Role || req.body.role);
        const requestingRole = normalizeRole(req.user.role);
        const memberId = req.body.MemberId || req.body.memberId || null;
        const requestedOrganizationId =
            req.body.OrganizationId ||
            req.body.organizationId ||
            req.headers['x-organization-id'] ||
            req.user.organizationId;
        const organizationId = requestingRole === 'SUPER_ADMIN'
            ? requestedOrganizationId
            : req.user.organizationId;

        if (!fullName || !email || !password || !role || !organizationId) {
            return res.status(400).json({
                success:false,
                message:'Full name, email, password, role and organization are required'
            });
        }

        if (password.length < 8) {
            return res.status(400).json({
                success:false,
                message:'Password must contain at least 8 characters'
            });
        }

        if (!isKnownRole(role)) {
            return res.status(400).json({ success:false, message:'Invalid user role' });
        }

        if (!canAssignRole(requestingRole, role)) {
            return res.status(403).json({ success:false, message:'You cannot assign this role' });
        }
        if (role === 'MEMBER') {
            if (!memberId) {
                return res.status(400).json({ success:false, message:'Select the member for this member account' });
            }
            const memberResult = await db.query(`
                SELECT "Id" FROM "Members"
                WHERE "Id" = $1 AND "OrganizationId" = $2
                LIMIT 1
            `, [memberId, organizationId]);
            if (memberResult.rows.length === 0) {
                return res.status(400).json({ success:false, message:'Selected member does not belong to this organization' });
            }
        }

        const existing = await db.query(`
            SELECT "Id"
            FROM "AdminUsers"
            WHERE LOWER("Email") = $1
            LIMIT 1
        `, [email]);

        if (existing.rows.length > 0) {
            return res.status(409).json({ success:false, message:'Email already exists' });
        }

        const passwordHash = await bcrypt.hash(password, 12);

        const insertResult = await db.query(`
            INSERT INTO "AdminUsers"
            (
                "OrganizationId",
                "FullName",
                "Email",
                "PasswordHash",
                "Role",
                "Status",
                "MemberId",
                "CreatedAt"
            )
            VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6, CURRENT_TIMESTAMP)
            RETURNING "Id"
        `, [organizationId, fullName, email, passwordHash, role, memberId]);

        const userId = insertResult.rows[0].Id;

        await writeAuditEvent({
            req,
            organizationId,
            action:'CREATE',
            entityType:'USER',
            entityId:userId,
            summary:`User ${email} created with role ${role}`,
            afterData:{ id:userId, organizationId, fullName, email, role, status:'ACTIVE' }
        });

        res.status(201).json({ success:true, message:'User created successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success:false, message:'Unable to create user' });
    }
});

router.get('/users', authMiddleware, authorizeRoles('SUPER_ADMIN', 'ADMIN'), ...userManagementGuard, async (req, res) => {
    try {
        const role = normalizeRole(req.user.role);
        const selectedOrganizationId = req.headers['x-organization-id'];
        const params = [];
        let where = '';

        if (role === 'SUPER_ADMIN' && selectedOrganizationId) {
            params.push(selectedOrganizationId);
            where = 'WHERE "OrganizationId" = $1';
        } else if (role !== 'SUPER_ADMIN') {
            params.push(req.user.organizationId);
            where = 'WHERE "OrganizationId" = $1';
        }

        const result = await db.query(`
            SELECT
                "Id",
                "OrganizationId",
                "FullName",
                "Email",
                "Role",
                "Status",
                "CreatedAt"
            FROM "AdminUsers"
            ${where}
            ORDER BY "FullName" ASC
        `, params);

        res.json({ success:true, data:result.rows });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success:false, message:'Unable to load users' });
    }
});

router.put('/users/:id', authMiddleware, authorizeRoles('SUPER_ADMIN', 'ADMIN'), ...userManagementGuard, async (req, res) => {
    try {
        const userId = req.params.id;
        const fullName = String(req.body.FullName || '').trim();
        const email = String(req.body.Email || '').trim().toLowerCase();
        const role = normalizeRole(req.body.Role);
        const actorRole = normalizeRole(req.user?.role);

        if (!fullName || !email || !role) {
            return res.status(400).json({ success:false, message:'Full name, email and role are required' });
        }

        if (!isKnownRole(role)) {
            return res.status(400).json({ success:false, message:'Invalid user role' });
        }

        if (!canAssignRole(actorRole, role)) {
            return res.status(403).json({ success:false, message:'You cannot assign this role' });
        }

        const beforeResult = await db.query(`
            SELECT "Id", "OrganizationId", "FullName", "Email", "Role", "Status"
            FROM "AdminUsers"
            WHERE "Id" = $1
            LIMIT 1
        `, [userId]);

        if (beforeResult.rows.length === 0) {
            return res.status(404).json({ success:false, message:'User not found' });
        }

        const beforeUser = beforeResult.rows[0];

        if (actorRole !== 'SUPER_ADMIN' && !sameId(beforeUser.OrganizationId, req.user.organizationId)) {
            return res.status(403).json({ success:false, message:'You can only manage users in your organization' });
        }

        if (actorRole === 'ADMIN' && ['SUPER_ADMIN', 'ADMIN'].includes(normalizeRole(beforeUser.Role))) {
            return res.status(403).json({ success:false, message:'Organization administrators cannot edit administrator accounts' });
        }

        const duplicateResult = await db.query(`
            SELECT "Id"
            FROM "AdminUsers"
            WHERE LOWER("Email") = $1
              AND "Id" <> $2
            LIMIT 1
        `, [email, userId]);

        if (duplicateResult.rows.length > 0) {
            return res.status(409).json({ success:false, message:'Email already exists' });
        }

        await db.query(`
            UPDATE "AdminUsers"
            SET
                "FullName" = $1,
                "Email" = $2,
                "Role" = $3,
                "UpdatedAt" = CURRENT_TIMESTAMP
            WHERE "Id" = $4
        `, [fullName, email, role, userId]);

        await writeAuditEvent({
            req,
            organizationId:beforeUser.OrganizationId,
            action:'UPDATE',
            entityType:'USER',
            entityId:userId,
            summary:`User ${beforeUser.Email} updated`,
            beforeData:userSummary(beforeUser),
            afterData:{ id:userId, organizationId:beforeUser.OrganizationId, fullName, email, role, status:beforeUser.Status }
        });

        res.json({ success:true, message:'User updated successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success:false, message:'Unable to update user' });
    }
});

router.put('/users/:id/status', authMiddleware, authorizeRoles('SUPER_ADMIN', 'ADMIN'), ...userManagementGuard, async (req, res) => {
    try {
        const userId = req.params.id;
        const status = String(req.body.Status || '').trim().toUpperCase();

        if (!['ACTIVE', 'INACTIVE'].includes(status)) {
            return res.status(400).json({ success:false, message:'Invalid status' });
        }

        const beforeResult = await db.query(`
            SELECT "Id", "OrganizationId", "FullName", "Email", "Role", "Status"
            FROM "AdminUsers"
            WHERE "Id" = $1
            LIMIT 1
        `, [userId]);

        if (beforeResult.rows.length === 0) {
            return res.status(404).json({ success:false, message:'User not found' });
        }

        const beforeUser = beforeResult.rows[0];
        const actorRole = normalizeRole(req.user?.role);

        if (sameId(userId, req.user?.id) && status === 'INACTIVE') {
            return res.status(400).json({ success:false, message:'You cannot deactivate your own account' });
        }

        if (actorRole !== 'SUPER_ADMIN' && !sameId(beforeUser.OrganizationId, req.user.organizationId)) {
            return res.status(403).json({ success:false, message:'You can only manage users in your organization' });
        }

        if (actorRole === 'ADMIN' && ['SUPER_ADMIN', 'ADMIN'].includes(normalizeRole(beforeUser.Role))) {
            return res.status(403).json({ success:false, message:'Organization administrators cannot change administrator account status' });
        }

        await db.query(`
            UPDATE "AdminUsers"
            SET "Status" = $1,
                "UpdatedAt" = CURRENT_TIMESTAMP
            WHERE "Id" = $2
        `, [status, userId]);

        await writeAuditEvent({
            req,
            organizationId:beforeUser.OrganizationId,
            action:'UPDATE',
            entityType:'USER',
            entityId:userId,
            summary:`User ${beforeUser.Email} status changed to ${status}`,
            beforeData:userSummary(beforeUser),
            afterData:{ ...userSummary(beforeUser), status }
        });

        res.json({ success:true, message:'Status updated' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success:false, message:'Unable to update status' });
    }
});

router.put('/users/:id/reset-password', authMiddleware, authorizeRoles('SUPER_ADMIN', 'ADMIN'), ...userManagementGuard, async (req, res) => {
    try {
        const userId = req.params.id;
        const password = String(req.body.Password || '');

        if (password.length < 8) {
            return res.status(400).json({ success:false, message:'Password must be at least 8 characters' });
        }

        const beforeResult = await db.query(`
            SELECT "Id", "OrganizationId", "FullName", "Email", "Role", "Status"
            FROM "AdminUsers"
            WHERE "Id" = $1
            LIMIT 1
        `, [userId]);

        if (beforeResult.rows.length === 0) {
            return res.status(404).json({ success:false, message:'User not found' });
        }

        const beforeUser = beforeResult.rows[0];
        const actorRole = normalizeRole(req.user?.role);

        if (actorRole !== 'SUPER_ADMIN' && !sameId(beforeUser.OrganizationId, req.user.organizationId)) {
            return res.status(403).json({ success:false, message:'You can only reset passwords for users in your organization' });
        }

        if (actorRole === 'ADMIN' && ['SUPER_ADMIN', 'ADMIN'].includes(normalizeRole(beforeUser.Role))) {
            return res.status(403).json({ success:false, message:'Organization administrators cannot reset administrator passwords' });
        }

        const passwordHash = await bcrypt.hash(password, 12);

        await db.query(`
            UPDATE "AdminUsers"
            SET "PasswordHash" = $1,
                "UpdatedAt" = CURRENT_TIMESTAMP
            WHERE "Id" = $2
        `, [passwordHash, userId]);

        await writeAuditEvent({
            req,
            organizationId:beforeUser.OrganizationId,
            action:'UPDATE',
            entityType:'USER',
            entityId:userId,
            summary:`Password reset for ${beforeUser.Email}`,
            metadata:{ targetUser:beforeUser.Email }
        });

        res.json({ success:true, message:'Password reset successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success:false, message:'Unable to reset password' });
    }
});

module.exports = router;

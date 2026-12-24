const EXPIRED_PLAN_CODE = 'EXPIRED';

async function ensureExpiredPlan(tx) {
    const existing = await tx.query(`
        SELECT "Id", "PlanCode", "PlanName"
        FROM "SubscriptionPlans"
        WHERE UPPER("PlanCode") = $1
        LIMIT 1
    `, [EXPIRED_PLAN_CODE]);

    if (existing.rows[0]) return existing.rows[0];

    const created = await tx.query(`
        INSERT INTO "SubscriptionPlans"
        (
            "PlanCode", "PlanName", "Description", "MonthlyPrice",
            "AnnualPrice", "IsActive", "CreatedAt", "UpdatedAt"
        )
        VALUES
        (
            $1, 'Subscription required', 'Read-only account state until a paid subscription is active.',
            0, 0, TRUE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
        )
        RETURNING "Id", "PlanCode", "PlanName"
    `, [EXPIRED_PLAN_CODE]);

    return created.rows[0];
}

function selectSubscriptionSql() {
    return `
        SELECT
            s."Id", s."OrganizationId", s."PlanId", s."Status",
            s."StartDate", s."EndDate", s."TrialEndsAt", s."GraceEndsAt",
            s."CreatedAt", p."PlanCode", p."PlanName", p."Description",
            p."MonthlyPrice", p."AnnualPrice", p."MaxMembers", p."MaxUsers",
            p."MaxOrganizations"
        FROM "OrganizationSubscriptions" s
        INNER JOIN "SubscriptionPlans" p ON p."Id" = s."PlanId"
        WHERE s."OrganizationId" = $1
          AND (
                (s."Status" = 'ACTIVE'
                    AND (s."EndDate" IS NULL OR s."EndDate" >= CURRENT_DATE))
             OR (s."Status" = 'GRACE'
                    AND (s."GraceEndsAt" IS NULL OR s."GraceEndsAt" >= CURRENT_TIMESTAMP))
             OR s."Status" = 'EXPIRED'
          )
        ORDER BY
            CASE s."Status"
                WHEN 'ACTIVE' THEN 0
                WHEN 'GRACE' THEN 1
                WHEN 'EXPIRED' THEN 2
                ELSE 3
            END,
            s."EndDate" DESC NULLS LAST,
            s."CreatedAt" DESC
        LIMIT 1
    `;
}

async function resolveSubscriptionState(db, organizationId) {
    return db.transaction(async tx => {
        await tx.query(`
            SELECT "Id"
            FROM "Organizations"
            WHERE "Id" = $1
            FOR UPDATE
        `, [organizationId]);

        const expiredPlan = await ensureExpiredPlan(tx);

        await tx.query(`
            UPDATE "OrganizationSubscriptions"
            SET
                "Status" = 'EXPIRED',
                "UpdatedAt" = CURRENT_TIMESTAMP
            WHERE "OrganizationId" = $1
              AND (
                    ("Status" = 'ACTIVE'
                        AND "EndDate" IS NOT NULL
                        AND "EndDate" < CURRENT_DATE)
                 OR ("Status" = 'GRACE'
                        AND "GraceEndsAt" IS NOT NULL
                        AND "GraceEndsAt" < CURRENT_TIMESTAMP)
                 OR ("Status" = 'TRIAL'
                        AND "TrialEndsAt" IS NOT NULL
                        AND "TrialEndsAt" < CURRENT_TIMESTAMP)
              )
        `, [organizationId]);

        await tx.query(`
            UPDATE "OrganizationSubscriptions"
            SET
                "Status" = 'EXPIRED',
                "UpdatedAt" = CURRENT_TIMESTAMP
            WHERE "OrganizationId" = $1
              AND "Status" = 'TRIAL'
        `, [organizationId]);

        const current = await tx.query(selectSubscriptionSql(), [organizationId]);
        if (current.rows[0]) {
            if (current.rows[0].Status === 'EXPIRED') {
                return { ...current.rows[0], PreviousPlanId: current.rows[0].PlanId,
                    PlanId: expiredPlan.Id, PlanCode: expiredPlan.PlanCode,
                    PlanName: expiredPlan.PlanName };
            }
            return current.rows[0];
        }

        await tx.query(`
            INSERT INTO "OrganizationSubscriptions"
            (
                "OrganizationId", "PlanId", "Status", "StartDate",
                "EndDate", "TrialEndsAt", "CreatedAt", "UpdatedAt"
            )
            VALUES
            (
                $1, $2, 'EXPIRED', CURRENT_DATE,
                NULL, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
            )
        `, [organizationId, expiredPlan.Id]);

        const expired = await tx.query(selectSubscriptionSql(), [organizationId]);
        if (!expired.rows[0]) {
            throw new Error('Unable to establish expired subscription access');
        }

        return expired.rows[0];
    });
}

function isPaidSubscription(subscription) {
    return ['ACTIVE', 'GRACE'].includes(
        String(subscription?.Status || '').toUpperCase()
    );
}

module.exports = { resolveSubscriptionState, isPaidSubscription };

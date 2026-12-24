const db = require('../db');

function requireFeature(featureCode) {
    return async (req, res, next) => {
        try {
            if (req.user?.demo === true && ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
                return next();
            }

            if (!req.subscription?.PlanId || String(req.subscription?.Status || '').toUpperCase() === 'EXPIRED') {
                return res.status(403).json({
                    success:false,
                    code:'SUBSCRIPTION_REQUIRED',
                    message:'An active subscription is required for this feature.'
                });
            }

            const result = await db.query(`
                SELECT "Id"
                FROM "FeatureEntitlements"
                WHERE "PlanId" = $1
                  AND "FeatureCode" = $2
                  AND "IsEnabled" = TRUE
                LIMIT 1
            `, [req.subscription.PlanId, featureCode]);

            if (result.rows.length === 0) {
                const expired = String(req.subscription?.Status || '').toUpperCase() === 'EXPIRED';
                return res.status(403).json({
                    success:false,
                    code:expired ? 'SUBSCRIPTION_REQUIRED' : 'PLAN_UPGRADE_REQUIRED',
                    message:expired
                        ? 'Your subscription has expired. Choose a plan to continue using this feature.'
                        : `Your current plan does not include ${featureCode.replace(/_/g, ' ').toLowerCase()}. Upgrade your subscription to continue.`,
                    subscriptionUrl:'/subscription-purchase.html'
                });
            }

            next();
        } catch (err) {
            console.error(err);

            res.status(500).json({
                success:false,
                message:'Feature access validation failed'
            });
        }
    };
}

module.exports = requireFeature;

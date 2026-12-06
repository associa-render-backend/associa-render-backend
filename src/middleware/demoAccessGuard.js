const jwt = require('jsonwebtoken');

const SYSTEM_AREAS = [
    '/api/organizations',
    '/api/subscriptions',
    '/api/backup',
    '/api/backups',
    '/api/settings',
    '/api/bulk-upload',
    '/api/campaigns'
];

const DEMO_WRITE_AREAS = [
    '/api/members',
    '/api/obligations',
    '/api/member-obligations',
    '/api/payments',
    '/api/financial-transactions',
    '/api/bank-reconciliation'
];

function isDemoRequest(req) {
    const header = String(req.headers.authorization || '');

    if (!header.startsWith('Bearer ')) {
        return false;
    }

    try {
        const token = header.slice(7).trim();
        return jwt.verify(token, process.env.JWT_SECRET).demo === true;
    } catch (error) {
        return false;
    }
}

function rejectDemoSystemAction(res) {
    return res.status(403).json({
        success: false,
        code: 'DEMO_ACTION_RESTRICTED',
        message: 'This action is not available in the public demo. You can explore the core association workflow, but licensing, system administration, bulk imports, campaigns and backups are protected.'
    });
}

function demoAccessGuard(req, res, next) {
    if (!isDemoRequest(req)) {
        return next();
    }

    const path = req.path;
    const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);

    if (SYSTEM_AREAS.some(prefix => path.startsWith(prefix))) {
        return rejectDemoSystemAction(res);
    }

    if (path.startsWith('/api/auth/users')) {
        return rejectDemoSystemAction(res);
    }

    if (isWrite && !DEMO_WRITE_AREAS.some(prefix => path.startsWith(prefix))) {
        if (path === '/api/auth/logout') {
            return next();
        }

        return rejectDemoSystemAction(res);
    }

    next();
}

module.exports = demoAccessGuard;
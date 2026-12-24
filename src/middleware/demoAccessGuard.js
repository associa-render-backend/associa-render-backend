const jwt = require('jsonwebtoken');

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
        code: 'DEMO_SUBSCRIPTION_REQUIRED',
        message: 'You are exploring the public demo. Subscribe to create, change, print, export, reconcile, upload, or administer live association data.',
        subscriptionUrl: '/signup.html'
    });
}

function demoAccessGuard(req, res, next) {
    if (!isDemoRequest(req)) {
        return next();
    }

    const path = req.path;
    const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);

    if (isWrite) {
        if (path === '/api/auth/logout') {
            return next();
        }

        return rejectDemoSystemAction(res);
    }

    next();
}

module.exports = demoAccessGuard;

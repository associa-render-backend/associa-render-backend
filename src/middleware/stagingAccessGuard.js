const crypto = require('crypto');

function stagingAccessGuard(req, res, next) {
    if (process.env.STAGING_LOCKDOWN !== 'true') return next();

    const expected = process.env.STAGING_ACCESS_KEY || '';
    const supplied = req.get('x-staging-access-key') || '';
    const expectedBytes = Buffer.from(expected, 'utf8');
    const suppliedBytes = Buffer.from(supplied, 'utf8');

    if (
        expectedBytes.length < 32 ||
        suppliedBytes.length !== expectedBytes.length ||
        !crypto.timingSafeEqual(expectedBytes, suppliedBytes)
    ) {
        return res.status(403).json({ success:false, message:'Staging access denied.' });
    }

    return next();
}

module.exports = stagingAccessGuard;

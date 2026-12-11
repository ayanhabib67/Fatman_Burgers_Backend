const config = require('../../../config');
const { verifyHmacJwt, bearerToken } = require('../lib/jwt');

/* Every request from Foodpanda carries a JWT signed with our plugin secret and the claim
   service: "middleware". Anything else is refused with 401. FOODPANDA_ENABLED=false turns the
   whole integration off (500, so Foodpanda retries rather than treating orders as refused). */

/* The caller's address for the allow-list. Only a connection from this machine (nginx in front of
   the API) may say who it is passing on, and then only the rightmost X-Forwarded-For entry counts:
   nginx adds that one for the connection it got, while anything left of it was written by the
   caller. Any other connection is judged by its own address, whatever headers it sends. */
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1)$/;
const bare = (ip) => String(ip || '').trim().replace(/^::ffff:/, '');
const clientIp = (req) => {
  const peer = bare(req.socket && req.socket.remoteAddress);
  const fwd = String((req.headers && req.headers['x-forwarded-for']) || '').split(',').map(bare).filter(Boolean);
  return LOOPBACK.test(peer) && fwd.length ? fwd[fwd.length - 1] : peer;
};

const pluginAuth = (req, res, next) => {
  const fp = config.foodpanda;
  if (!fp.enabled) {
    return res.status(500).json({ message: 'integration disabled' });
  }
  if (fp.allowedIps.length && !fp.allowedIps.includes(clientIp(req))) {
    console.warn(`[foodpanda] refused ${req.method} ${req.originalUrl} from ${clientIp(req)} (not on the allowed list)`);
    return res.status(401).json({ message: 'unauthorized' });
  }
  const check = verifyHmacJwt(bearerToken(req.headers.authorization), fp.pluginSecret);
  if (!check.ok || check.payload.service !== 'middleware') {
    console.warn(`[foodpanda] refused ${req.method} ${req.originalUrl} from ${clientIp(req)}: ${check.ok ? 'no service claim' : check.error}`);
    return res.status(401).json({ message: 'unauthorized' });
  }
  return next();
};

module.exports = { pluginAuth, clientIp };

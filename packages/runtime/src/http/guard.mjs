import net from 'node:net';

const THIS_COMPUTER = ['localhost', '127.0.0.1', '[::1]'];
const LOOPBACK = /^(localhost|::1|(::ffff:)?127(\.\d+){3})$/i;
const HOST = /^(\[[\da-f:.]+\]|[^\s:/?#@\\[\]]+)(:\d+)?$/i;
const ORIGIN = /^https?:\/\/(.+)$/i;
const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
const POLICY = 'Content-Security-Policy';
const NO_FRAMES = "frame-ancestors 'none'";

/**
 * The name in a `Host` value, without its port and spelled as browsers do.
 * @param {string | undefined} value
 * @returns {string | null} Null when it is not a plain host.
 */
function hostName(value) {
  if (!value || !HOST.test(value)) return null;
  try {
    return new URL(`http://${value}`).hostname;
  } catch {
    return null;
  }
}

/** @param {string} origin */
function originName(origin) {
  return hostName(ORIGIN.exec(origin)?.[1]);
}

/**
 * @param {import('express').Response} res
 * @param {string} error
 * @param {string} message
 */
function refuse(res, error, message) {
  res.status(403).json({ error, message });
}

/** @param {string} name A host without a port, maybe a bare IPv6 address. */
function configuredName(name) {
  return hostName(net.isIPv6(name) ? `[${name}]` : name);
}

/**
 * Add the policy just before the headers go out, when it is known whether the
 * response has one already, such as the stricter one Express gives its errors.
 * @param {import('express').Response} res
 */
function forbidFrames(res) {
  const { writeHead } = res;
  res.writeHead = /** @type {typeof writeHead} */ (
    function addPolicy(/** @type {*[]} */ ...args) {
      const given = res.getHeader(POLICY);
      res.setHeader(POLICY, given ? `${given}; ${NO_FRAMES}` : NO_FRAMES);
      return writeHead.apply(res, /** @type {*} */ (args));
    }
  );
}

/**
 * Middleware that keeps other websites out, as there is no login. It belongs
 * before every route.
 *
 * While only this computer can connect, a request must name a host that is known
 * to be this one: a website can point its own name at 127.0.0.1, and the browser
 * then takes the page here for a part of that website. On any other address the
 * names people use cannot be known, so there every host is accepted. A request
 * that changes something must in both cases come from a page served here, or from
 * no page at all. No page may be shown inside another website.
 * @param {object} [options]
 * @param {string} [options.host] The configured host.
 * @param {() => string | undefined} [options.address] The address listened on, once it is known.
 * @param {NodeJS.ProcessEnv} [options.env] `PIPEOTTER_ALLOWED_HOSTS` has more names, separated by commas.
 * @returns {import('express').RequestHandler}
 */
export function createGuard({ host = '127.0.0.1', address, env = process.env } = {}) {
  const more = (env.PIPEOTTER_ALLOWED_HOSTS ?? '').split(',').map((name) => name.trim());
  const allowed = new Set([...THIS_COMPUTER, ...[host, ...more].map(configuredName)]);
  allowed.delete(null);

  return (req, res, next) => {
    forbidFrames(res);
    const name = hostName(req.headers.host);
    if (LOOPBACK.test(address?.() ?? host) && !allowed.has(name)) {
      refuse(res, 'host_not_allowed', 'this host name is not allowed. To allow it, add it to PIPEOTTER_ALLOWED_HOSTS');
      return;
    }
    const { origin } = req.headers;
    if (!READS.has(req.method) && origin !== undefined) {
      const from = originName(origin);
      if (!from || (from !== name && !allowed.has(from))) {
        refuse(res, 'origin_not_allowed', 'requests from other websites are not allowed');
        return;
      }
    }
    next();
  };
}

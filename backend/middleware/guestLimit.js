// Per-process limits for the shared free quota. Count both endpoints together.
module.exports = function guestLimit() {
  const clients = new Map();
  let reset = 0;
  let total = 0;
  return (req, res, next) => {
    const now = Date.now();
    if (now >= reset) {
      reset = now + 60000;
      total = 0;
      clients.clear();
    }
    const count = clients.get(req.ip) || 0;
    if (count >= 5 || total >= 10) {
      res.set('Retry-After', String(Math.ceil((reset - now) / 1000)));
      return res.status(429).json({ error: 'Chat limit reached. Please try again in a minute.' });
    }
    clients.set(req.ip, count + 1);
    total++;
    next();
  };
};

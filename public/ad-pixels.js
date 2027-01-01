/*
 * Ad platform pixels: Meta, Roku, OpenAI and Reddit.
 *
 * Same IDs and events as ainative.studio (lib/analytics/adPixels.ts there).
 * Pixel IDs are public: they ship in every page. Only the event, an amount and
 * an event ID are sent, never an email, name or user ID.
 *
 * Nothing loads on other hosts (local, preview, staging), in automated browsers,
 * for visitors who send Global Privacy Control, or for visitors whose time zone
 * is in Europe, where ad cookies need consent first and this site has no banner.
 *
 * Pages report conversions with:
 *   window.adConvert?.('lead' | 'signup' | 'purchase', { eventId, value, skipMeta })
 */
(function (w, d, n) {
  var HOSTS = ['builder.ainative.studio', 'zerodb.ainative.studio', 'ainative.ax', 'www.ainative.ax',
    'zeropipeline.ainative.studio', 'opencapstack.com', 'www.opencapstack.com'];
  var IDS = { meta: '1532690008924262', roku: 'Pacc7XVMWIqY', openai: 'PABVWgCaFfnhRPFUYRn2Pq', reddit: 'a2_i6t497ud65k9' };
  if (w.adConvert || HOSTS.indexOf(w.location.hostname) < 0 || n.webdriver || n.globalPrivacyControl) return;
  var zone = '';
  try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* no zone */ }
  if (/^(Europe\/|Atlantic\/(Reykjavik|Canary|Madeira|Azores|Faroe)|Asia\/Nicosia|Asia\/Famagusta)/.test(zone)) return;

  function load(src) {
    var s = d.createElement('script');
    s.async = true; s.src = src;
    (d.head || d.documentElement).appendChild(s);
  }
  // Each platform's script looks for its own queue name, so these differ on purpose.
  if (!w.fbq) {
    var f = w.fbq = function () { f.callMethod ? f.callMethod.apply(f, arguments) : f.queue.push(arguments); };
    if (!w._fbq) w._fbq = f;
    f.push = f; f.loaded = true; f.version = '2.0'; f.queue = [];
    load('https://connect.facebook.net/en_US/fbevents.js');
    w.fbq('init', IDS.meta);
  }
  if (!w.rkp) {
    var r = w.rkp = function () {
      var a = Array.prototype.slice.call(arguments); a.push(Date.now());
      r.eventProcessor ? r.eventProcessor.apply(r, a) : r.queue.push(a);
    };
    r.initiatorVersion = '1.0'; r.queue = []; r.load = load;
    load('https://cdn.ravm.tv/ust/dist/rkp.loader.js');
    w.rkp('init', IDS.roku);
  }
  if (!w.oaiq) {
    var q = w.oaiq = function () { q.q.push(arguments); };
    q.q = [];
    load('https://bzrcdn.openai.com/sdk/oaiq.min.js');
    w.oaiq('init', { pixelId: IDS.openai });
  }
  if (!w.rdt) {
    var p = w.rdt = function () { p.sendEvent ? p.sendEvent.apply(p, arguments) : p.callQueue.push(arguments); };
    p.callQueue = [];
    load('https://www.redditstatic.com/ads/pixel.js');
    w.rdt('init', IDS.reddit);
  }

  // One broken pixel must not stop the others, or the page.
  function each(calls) { calls.forEach(function (c) { try { c(); } catch (e) { console.error('Ad pixel failed:', e); } }); }
  function pageView() {
    each([
      function () { w.fbq('track', 'PageView'); },
      function () { w.rkp('event', 'PAGE_VIEW'); },
      function () { w.oaiq('measure', 'page_viewed', { type: 'contents' }); },
      function () { w.rdt('track', 'PageVisit'); },
    ]);
  }
  var NAMES = {
    lead: { meta: 'Lead', roku: 'LEAD', openai: 'lead_created', reddit: 'Lead' },
    signup: { meta: 'CompleteRegistration', roku: 'SIGN_UP', openai: 'registration_completed', reddit: 'SignUp' },
    purchase: { meta: 'Purchase', roku: 'PURCHASE', openai: 'order_created', reddit: 'Purchase' },
  };
  w.adConvert = function (kind, opts) {
    var e = NAMES[kind], o = opts || {};
    if (!e) return;
    var id = o.eventId || kind + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
    var money = typeof o.value === 'number' ? { value: o.value, currency: 'USD' } : {};
    var cents = typeof o.value === 'number' ? { amount: Math.round(o.value * 100), currency: 'USD' } : {};
    each([
      function () { if (!o.skipMeta) w.fbq('track', e.meta, money, { eventID: id }); },
      function () { w.rkp('event', e.roku, money); },
      function () { w.oaiq('measure', e.openai, Object.assign({ type: kind === 'purchase' ? 'contents' : 'customer_action' }, cents), { event_id: id }); },
      function () { w.rdt('track', e.reddit, Object.assign({ conversionId: id }, money)); },
    ]);
  };

  // Count in-app navigations too. Meta already counts those by itself.
  var last = w.location.pathname;
  function moved() {
    if (w.location.pathname === last) return;
    last = w.location.pathname;
    each([
      function () { w.rkp('event', 'PAGE_VIEW'); },
      function () { w.oaiq('measure', 'page_viewed', { type: 'contents' }); },
      function () { w.rdt('track', 'PageVisit'); },
    ]);
  }
  ['pushState', 'replaceState'].forEach(function (m) {
    var orig = w.history[m];
    w.history[m] = function () { var out = orig.apply(this, arguments); setTimeout(moved, 0); return out; };
  });
  w.addEventListener('popstate', moved);
  pageView();
})(window, document, navigator);

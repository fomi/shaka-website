// Cloudflare Worker entry for the "shaka-website" project.
//
// Routing is asset-first: any request that matches a static file (index.html,
// checkin-school.html -> /checkin-school, admin.html -> /admin, ...) is served
// directly and NEVER runs this Worker.
//
// This Worker handles only these paths:
//   POST /api/checkin                 PUBLIC (beach/shop check-in form)
//   GET  /admin/api/me                identity + role
//   GET  /admin/api/clients           check-ins list      owner, rental, instructor
//   GET  /admin/api/rentals           rentals overview     owner, rental
//   POST /admin/api/client-update     edit check-in        owner
//   POST /admin/api/client-delete     delete check-in      owner
//   GET  /api/settings                PUBLIC (orari, chiusure, promo)
//   POST /admin/api/settings          orari e chiusure     owner, rental
//   POST /admin/api/promo             promo e stagioni     owner, rental
//   GET  /rental/api/me              identity + role
//   GET  /rental/api/clients          shop check-ins       owner, rental
//   GET  /rental/api/rentals          rentals list         owner, rental
//   POST /rental/api/rental           add/edit rental      owner, rental
//   POST /rental/api/rental-delete    delete rental        owner, rental
//
// /admin/* and /rental/* are behind Cloudflare Access (two applications), so any
// request reaching these handlers has already been authenticated by Access,
// which injects the Cf-Access-Authenticated-User-Email header. We map that email
// to a role and enforce per-role permissions here as a second layer of defense.
//
// Bindings/secrets (wrangler.jsonc + project secrets):
//   ASSETS            -> static assets binding
//   DB                -> D1 database binding -> shaka-clients
//   TURNSTILE_SECRET  -> secret (Turnstile secret key, used by /api/checkin)

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'content-type': 'application/json; charset=utf-8' }
  });
}

// ---- Roles --------------------------------------------------------------
// Email (from Cloudflare Access) -> role. Lowercase keys.
const ROLES = {
  'fomigiorgix@gmail.com': 'owner',      // Giorgio: full access
  'info@shaka-fuerte.com': 'rental',     // Matteo: rental full + check-ins read only
  'shaka.center@gmail.com': 'instructor' // Instructors: check-ins read only
};

function getUser(request) {
  const email = (request.headers.get('Cf-Access-Authenticated-User-Email') || '').trim().toLowerCase();
  return { email: email, role: ROLES[email] || null };
}

// Permissions per role.
//   checkins_read  : view the check-ins table
//   rentals_read   : view rentals (admin overview + /rental page)
//   rentals_write  : add / edit / delete rentals
//   checkins_write : edit / delete a check-in record
//   settings_write : edit the site settings (opening hours + promo bar)
function can(role, action) {
  if (role === 'owner') return true;
  if (role === 'rental') return action === 'checkins_read' || action === 'rentals_read' || action === 'rentals_write' || action === 'settings_write';
  if (role === 'instructor') return action === 'checkins_read';
  return false;
}

// Union of school + shop activities (canonical English values stored in DB).
const ALLOWED_ACTIVITIES = [
  'Windsurf lesson', 'Wingfoil lesson', 'Windsurf rental', 'Wingfoil rental', 'SUP / Kayak rental',
  'Kite rental', 'Kite lesson', 'Surf rental', 'Bodyboard / Skimboard rental', 'Skate rental'
];
const ALLOWED_POINTS = ['school', 'shop'];

const RENTAL_ITEMS = [
  'Windsurf rental', 'Kite rental', 'Kite lesson', 'Wingfoil rental',
  'Surf rental', 'Bodyboard / Skimboard rental', 'Skate rental', 'Other'
];

// ===== Email (Brevo transactional) ==========================================
// Welcome email on check-in (to everyone) and a Google-review request sent
// ~2 days later to marketing opt-ins only, driven by a Cron Trigger. Everything
// here runs only when BREVO_API_KEY is set and never blocks or breaks check-in.
const EMAIL = {
  from_name: 'Shaka Fuerte',
  from_email: 'hello@shaka-fuerte.com',
  reply_to: 'info@shaka-fuerte.com',
  logo: 'https://shaka-fuerte.com/images/logo-shaka-web.png',
  site: 'https://shaka-fuerte.com'
};
const REVIEW_LINKS = {
  school: 'https://g.page/r/CWE8qk9jJ7UhEBM/review',
  shop: 'https://g.page/r/CaZqaZ7KgNcKEBM/review'
};
// WhatsApp per punto (solo cifre, formato wa.me)
const WA = { shop: '34679561225', school: '34608461157' };
// "Come arrivare" per punto (link Maps, neutri per lingua)
const MAPS = {
  shop: 'https://www.google.com/maps?q=28.1565063,-14.2332454',
  school: 'https://www.google.com/maps?q=28.165547,-14.2189942'
};
const IG_URL = 'https://instagram.com/shaka_fuerte';
// Base del percorso per lingua: EN alla radice, le altre in cartella
const LANG_BASE = { en: '', es: '/es', it: '/it', de: '/de' };
const REVIEW_AFTER_RETURN_HOURS = 2;   // shop: recensione X ore dopo la restituzione
const REVIEW_DELAY_HOURS = 48;   // send the review request 2 days after check-in
const REVIEW_HOUR_FROM = 9;      // only send between 09:00 and 20:00 Canary time
const REVIEW_HOUR_TO = 20;
const REVIEW_BATCH = 40;         // max review emails per cron run

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
  });
}
function normLang(l) {
  const x = String(l || 'en').slice(0, 2).toLowerCase();
  return (x === 'es' || x === 'it' || x === 'de') ? x : 'en';
}

const LEGAL = {
  en: { terms: '/terms.html', privacy: '/privacy.html', tL: 'Terms & Conditions', pL: 'Privacy Policy' },
  es: { terms: '/es/terms.html', privacy: '/es/privacy.html', tL: 'Términos y Condiciones', pL: 'Política de Privacidad' },
  it: { terms: '/it/terms.html', privacy: '/it/privacy.html', tL: 'Termini e Condizioni', pL: 'Privacy Policy' },
  de: { terms: '/de/terms.html', privacy: '/de/privacy.html', tL: 'AGB', pL: 'Datenschutz' }
};
const COPY = {
  en: {
    hi: 'Hi', welcome: 'Welcome',
    w_sub: 'Welcome to Shaka, {name}!',
    w_body_shop: 'Thanks for checking in with Shaka Fuerte. Our Shop has everything ready for you: windsurf, kite, surf, surfskate and more to rent. If you want a hand choosing the right gear or some advice on wind and wave conditions, message us on WhatsApp or come by the Shop.',
    w_body_school: "Thanks for checking in with Shaka Fuerte. We're stoked to have you on the water with us. If you need anything during your stay, just ask our team on the spot or message us on WhatsApp.",
    w_sign: 'See you out there, the Shaka Fuerte team',
    btn_wa: 'Message us on WhatsApp',
    btn_map_shop: 'How to reach the Shop', btn_map_school: 'How to reach the School',
    cp_shop_eyebrow: 'Not just rental', cp_shop_head: 'Learn with us',
    cp_shop_text: 'Never tried windsurf or wingfoil? At our School in Costa Calma we run courses for all levels, every day.',
    cp_shop_link: 'Discover the School courses',
    offer_shop_title: '10% off the full course', offer_shop_sub: 'windsurf or wingfoil · valid during your stay',
    cp_school_eyebrow: 'Take Shaka Home', cp_school_head: 'Come by the Shop',
    cp_school_text: 'Drop by our Shop in Costa Calma: clothing, accessories and everything you need for your day on the water.',
    cp_school_link: 'Explore the Shop',
    offer_school_title: '10% in the Shop', offer_school_sub: 'on purchases over €50 · valid during your stay',
    ig: 'Follow us on Instagram @shaka_fuerte',
    r_sub: 'How was your session, {name}?',
    r_eyebrow: 'Thanks for stopping by', r_head: 'How did it go, {name}?',
    r_body: 'We hope you had a great time with Shaka Fuerte. If you have a minute, a quick Google review would mean a lot and helps other people find us.',
    r_btn: 'Leave a review',
    r_sign: 'Thank you and see you soon, the Shaka Fuerte team',
    unsub: 'Unsubscribe'
  },
  es: {
    hi: 'Hola', welcome: 'Bienvenido',
    w_sub: '¡Bienvenido a Shaka, {name}!',
    w_body_shop: 'Gracias por registrarte en Shaka Fuerte. En nuestro Shop tienes todo listo: alquiler de windsurf, kite, surf, surfskate y mucho más. Si quieres ayuda para elegir el equipo adecuado o un consejo sobre las condiciones de viento y olas, escríbenos por WhatsApp o pásate por el Shop.',
    w_body_school: 'Gracias por registrarte en Shaka Fuerte. Nos alegra tenerte con nosotros en el agua. Si necesitas cualquier cosa durante tu estancia, pregunta a nuestro equipo en el centro o escríbenos por WhatsApp.',
    w_sign: 'Nos vemos en el agua, el equipo de Shaka Fuerte',
    btn_wa: 'Escríbenos por WhatsApp',
    btn_map_shop: 'Cómo llegar al Shop', btn_map_school: 'Cómo llegar a la School',
    cp_shop_eyebrow: 'No solo alquiler', cp_shop_head: 'Aprende con nosotros',
    cp_shop_text: '¿Nunca has probado el windsurf o el wingfoil? En nuestra School de Costa Calma hacemos cursos para todos los niveles, cada día.',
    cp_shop_link: 'Descubre los cursos de la School',
    offer_shop_title: '10% en el curso completo', offer_shop_sub: 'windsurf o wingfoil · válido durante toda tu estancia',
    cp_school_eyebrow: 'Take Shaka Home', cp_school_head: 'Pásate por el Shop',
    cp_school_text: 'Pásate por nuestro Shop en Costa Calma: ropa, accesorios y todo lo que necesitas para tu día en el agua.',
    cp_school_link: 'Descubre el Shop',
    offer_school_title: '10% en el Shop', offer_school_sub: 'en compras superiores a 50€ · válido durante toda tu estancia',
    ig: 'Síguenos en Instagram @shaka_fuerte',
    r_sub: '¿Qué tal tu sesión, {name}?',
    r_eyebrow: 'Gracias por pasarte', r_head: '¿Qué tal, {name}?',
    r_body: 'Esperamos que lo hayas pasado genial con Shaka Fuerte. Si tienes un minuto, una breve reseña en Google significaría mucho y ayuda a que otros nos encuentren.',
    r_btn: 'Dejar una reseña',
    r_sign: 'Gracias y hasta pronto, el equipo de Shaka Fuerte',
    unsub: 'Darse de baja'
  },
  it: {
    hi: 'Ciao', welcome: 'Benvenuto',
    w_sub: 'Benvenuto a Shaka, {name}!',
    w_body_shop: "Grazie per esserti registrato da Shaka Fuerte. Nel nostro Shop trovi tutto pronto: noleggio di windsurf, kite, surf, surfskate e altro ancora. Se vuoi una mano a scegliere l'attrezzatura giusta o un consiglio sulle condizioni di vento e onde, scrivici su WhatsApp o passa dallo Shop.",
    w_body_school: 'Grazie per aver fatto il check-in da Shaka Fuerte. Siamo felici di averti con noi in acqua. Se ti serve qualcosa durante il soggiorno, chiedi al nostro team sul posto o scrivici su WhatsApp.',
    w_sign: 'Ci vediamo in acqua, il team di Shaka Fuerte',
    btn_wa: 'Scrivici su WhatsApp',
    btn_map_shop: 'Come arrivare allo Shop', btn_map_school: 'Come arrivare alla School',
    cp_shop_eyebrow: 'Non solo noleggio', cp_shop_head: 'Impara con noi',
    cp_shop_text: 'Mai provato il windsurf o il wingfoil? Nella nostra School a Costa Calma facciamo corsi per tutti i livelli, ogni giorno.',
    cp_shop_link: 'Scopri i corsi della School',
    offer_shop_title: '10% sul corso completo', offer_shop_sub: 'windsurf o wingfoil · valido per tutto il soggiorno',
    cp_school_eyebrow: 'Take Shaka Home', cp_school_head: 'Passa dallo Shop',
    cp_school_text: 'Fai un salto nel nostro Shop a Costa Calma: abbigliamento, accessori e tutto il necessario per la tua giornata in acqua.',
    cp_school_link: 'Scopri lo Shop',
    offer_school_title: '10% nello Shop', offer_school_sub: 'su una spesa superiore a 50€ · valido per tutto il soggiorno',
    ig: 'Seguici su Instagram @shaka_fuerte',
    r_sub: "Com'è andata la tua sessione, {name}?",
    r_eyebrow: 'Grazie per essere passato', r_head: "Com'è andata, {name}?",
    r_body: 'Speriamo tu ti sia divertito con Shaka Fuerte. Se hai un minuto, una breve recensione su Google per noi significa molto e aiuta altri a trovarci.',
    r_btn: 'Lascia una recensione',
    r_sign: 'Grazie e a presto, il team di Shaka Fuerte',
    unsub: 'Annulla iscrizione'
  },
  de: {
    hi: 'Hallo', welcome: 'Willkommen',
    w_sub: 'Willkommen bei Shaka, {name}!',
    w_body_shop: 'Danke für deinen Check-in bei Shaka Fuerte. In unserem Shop steht alles für dich bereit: Windsurf, Kite, Surf, Surfskate und mehr zum Verleih. Wenn du Hilfe bei der Wahl der richtigen Ausrüstung oder einen Tipp zu Wind und Wellen möchtest, schreib uns per WhatsApp oder komm im Shop vorbei.',
    w_body_school: 'Danke für deinen Check-in bei Shaka Fuerte. Schön, dass du mit uns aufs Wasser gehst. Wenn du während deines Aufenthalts etwas brauchst, frag einfach unser Team vor Ort oder schreib uns per WhatsApp.',
    w_sign: 'Wir sehen uns auf dem Wasser, dein Team von Shaka Fuerte',
    btn_wa: 'Schreib uns per WhatsApp',
    btn_map_shop: 'So erreichst du den Shop', btn_map_school: 'So erreichst du die School',
    cp_shop_eyebrow: 'Nicht nur Verleih', cp_shop_head: 'Lern mit uns',
    cp_shop_text: 'Noch nie Windsurfen oder Wingfoilen probiert? In unserer School in Costa Calma geben wir täglich Kurse für alle Levels.',
    cp_shop_link: 'Entdecke die Kurse der School',
    offer_shop_title: '10% auf den kompletten Kurs', offer_shop_sub: 'Windsurf oder Wingfoil · gültig während deines Aufenthalts',
    cp_school_eyebrow: 'Take Shaka Home', cp_school_head: 'Komm im Shop vorbei',
    cp_school_text: 'Komm in unserem Shop in Costa Calma vorbei: Kleidung, Accessoires und alles, was du für deinen Tag auf dem Wasser brauchst.',
    cp_school_link: 'Entdecke den Shop',
    offer_school_title: '10% im Shop', offer_school_sub: 'ab 50€ Einkauf · gültig während deines Aufenthalts',
    ig: 'Folge uns auf Instagram @shaka_fuerte',
    r_sub: 'Wie war deine Session, {name}?',
    r_eyebrow: 'Danke für deinen Besuch', r_head: "Wie war's, {name}?",
    r_body: 'Wir hoffen, du hattest eine tolle Zeit bei Shaka Fuerte. Wenn du eine Minute hast, würde uns eine kurze Bewertung auf Google sehr helfen und andere finden uns leichter.',
    r_btn: 'Bewertung abgeben',
    r_sign: 'Danke und bis bald, dein Team von Shaka Fuerte',
    unsub: 'Abmelden'
  }
};
const UNSUB_MSG = {
  en: { t: 'Unsubscribed', b: "You won't receive review request emails from us anymore.", inv: 'This unsubscribe link is not valid.' },
  es: { t: 'Baja confirmada', b: 'Ya no recibirás correos de solicitud de reseña por nuestra parte.', inv: 'Este enlace de baja no es válido.' },
  it: { t: 'Iscrizione annullata', b: 'Non riceverai più email di richiesta recensione da parte nostra.', inv: 'Questo link di disiscrizione non è valido.' },
  de: { t: 'Abgemeldet', b: 'Du erhältst von uns keine E-Mails mit Bewertungsanfragen mehr.', inv: 'Dieser Abmeldelink ist ungültig.' }
};

async function unsubToken(env, id) {
  const secret = env.TURNSTILE_SECRET || 'shaka-unsub';
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('unsub:' + id));
  return Array.from(new Uint8Array(sig)).slice(0, 12).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
}

// ---- Email building: bulletproof tables, Shaka style, dark-mode safe ---------
const MAIL_BG = '#ece6dd', CARD_BG = '#fbfaf7', FOOT_BG = '#141414';
const INK = '#141414', MUTED = '#9a8f7c', NAVY = '#273043', CORAL = '#FF7F50', WA_GREEN = '#25d366';
const FONT = 'Arial,Helvetica,sans-serif';

function mailButton(href, bg, color, label) {
  return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 8px"><tr>' +
    '<td align="center" bgcolor="' + bg + '" style="background:' + bg + ';border-radius:10px">' +
    '<a href="' + href + '" style="display:block;padding:13px 16px;color:' + color + ';text-decoration:none;font-weight:bold;letter-spacing:1px;text-transform:uppercase;font-size:13px;font-family:' + FONT + '">' + label + '</a>' +
    '</td></tr></table>';
}
function eyebrowHtml(txt) {
  return '<div style="font-size:11px;font-weight:bold;letter-spacing:3px;text-transform:uppercase;color:' + MUTED + ';margin:0 0 8px;font-family:' + FONT + '">' + txt + '</div>';
}
function headingHtml(txt) {
  return '<div style="font-size:30px;font-weight:bold;letter-spacing:1px;text-transform:uppercase;line-height:1.05;color:' + INK + ';margin:0 0 16px;font-family:' + FONT + '">' + txt + '</div>';
}
function promoBlock(eyebrow, head, text, link, linkLabel, offerTitle, offerSub) {
  return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:22px 0 0"><tr><td style="border-top:1px solid #ece6dd;padding-top:20px">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f3eee4;border-radius:14px"><tr><td style="padding:18px 18px 16px">' +
      '<div style="font-size:10px;font-weight:bold;letter-spacing:3px;text-transform:uppercase;color:#b07a4f;margin-bottom:5px;font-family:' + FONT + '">' + eyebrow + '</div>' +
      '<div style="font-size:22px;font-weight:bold;letter-spacing:1px;text-transform:uppercase;line-height:1.05;color:' + INK + ';margin-bottom:9px;font-family:' + FONT + '">' + head + '</div>' +
      '<p style="margin:0 0 12px;font-size:14.5px;line-height:1.5;color:#3a3a3a;font-family:' + FONT + '">' + text + '</p>' +
      '<a href="' + link + '" style="color:' + NAVY + ';text-decoration:none;font-weight:bold;letter-spacing:1.5px;text-transform:uppercase;font-size:12.5px;font-family:' + FONT + '">' + linkLabel + ' &rarr;</a>' +
    '</td></tr></table>' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:12px"><tr><td align="center" bgcolor="' + CORAL + '" style="background:' + CORAL + ';border-radius:14px;padding:14px 16px">' +
      '<div style="font-size:17px;font-weight:bold;letter-spacing:.5px;text-transform:uppercase;color:' + INK + ';line-height:1.15;font-family:' + FONT + '">' + offerTitle + '</div>' +
      '<div style="font-size:13px;color:#3a1e10;margin-top:3px;font-family:' + FONT + '">' + offerSub + '</div>' +
    '</td></tr></table>' +
  '</td></tr></table>';
}
function legalLine(L) {
  return '<div style="text-align:center;margin-top:6px">' +
    '<a href="' + EMAIL.site + L.terms + '" style="color:#8f897d;text-decoration:none;font-size:11px;letter-spacing:1.5px;text-transform:uppercase;font-family:' + FONT + '">' + L.tL + '</a>' +
    '<span style="color:#5a554c"> · </span>' +
    '<a href="' + EMAIL.site + L.privacy + '" style="color:#8f897d;text-decoration:none;font-size:11px;letter-spacing:1.5px;text-transform:uppercase;font-family:' + FONT + '">' + L.pL + '</a>' +
  '</div>';
}
function orgLine() {
  return '<div style="text-align:center;font-size:11px;font-weight:bold;letter-spacing:2px;text-transform:uppercase;color:#c9c2b4;font-family:' + FONT + '">Shaka Fuerte SL · Costa Calma, Fuerteventura</div>';
}
function mailBlock(cardInner, footerInner) {
  return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:' + MAIL_BG + '"><tr><td align="center" style="padding:24px 12px">' +
    '<!--[if mso]><table role="presentation" align="center" width="560" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->' +
    '<div style="max-width:560px;margin:0 auto">' +
      '<div style="text-align:center;padding:0 0 14px"><img src="' + EMAIL.logo + '" width="128" alt="Shaka Fuerte" style="width:128px;max-width:128px;height:auto;border:0;display:inline-block"></div>' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-radius:16px;overflow:hidden">' +
        '<tr><td style="background:' + CARD_BG + ';padding:26px 24px 22px;border-radius:16px 16px 0 0">' + cardInner + '</td></tr>' +
        '<tr><td style="background:' + FOOT_BG + ';padding:16px 22px;border-radius:0 0 16px 16px">' + footerInner + '</td></tr>' +
      '</table>' +
    '</div>' +
    '<!--[if mso]></td></tr></table><![endif]-->' +
    '</td></tr></table>';
}
function mailDoc(lang, inner) {
  return '<!doctype html><html lang="' + lang + '"><head>' +
    '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light">' +
    '</head><body style="margin:0;padding:0;background:' + MAIL_BG + '">' + inner + '</body></html>';
}
function mailShell(lang, cardInner, footerInner) {
  return mailDoc(lang, mailBlock(cardInner, footerInner));
}
// Etichetta separatrice usata solo nelle mail di prova combinate.
function testLabel(txt) {
  return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:' + MAIL_BG + '"><tr><td align="center" style="padding:18px 12px 0;font:bold 12px ' + FONT + ';letter-spacing:2px;text-transform:uppercase;color:' + NAVY + '">' + txt + '</td></tr></table>';
}

function welcomeParts(lang, point, name) {
  const t = COPY[lang];
  const L = LEGAL[lang] || LEGAL.en;
  const isShop = point === 'shop';
  const base = LANG_BASE[lang];
  const eyebrow = t.welcome + ' · ' + (isShop ? 'Shop' : 'School') + ' Costa Calma';
  const heading = name ? (t.hi + ' ' + name + '!') : (t.hi + '!');
  const body = isShop ? t.w_body_shop : t.w_body_school;
  const waHref = 'https://wa.me/' + (isShop ? WA.shop : WA.school);
  const mapHref = isShop ? MAPS.shop : MAPS.school;
  const mapLabel = isShop ? t.btn_map_shop : t.btn_map_school;
  const promo = isShop
    ? promoBlock(t.cp_shop_eyebrow, t.cp_shop_head, t.cp_shop_text, EMAIL.site + base + '/school.html', t.cp_shop_link, t.offer_shop_title, t.offer_shop_sub)
    : promoBlock(t.cp_school_eyebrow, t.cp_school_head, t.cp_school_text, EMAIL.site + base + '/shop.html#apparel', t.cp_school_link, t.offer_school_title, t.offer_school_sub);
  const card = eyebrowHtml(eyebrow) + headingHtml(heading) +
    '<p style="margin:0 0 20px;font-size:16px;line-height:1.55;color:#262626;font-family:' + FONT + '">' + body + '</p>' +
    mailButton(waHref, WA_GREEN, '#ffffff', t.btn_wa) +
    mailButton(mapHref, NAVY, '#ffffff', mapLabel) +
    promo +
    '<div style="text-align:center;margin-top:20px"><a href="' + IG_URL + '" style="color:' + NAVY + ';text-decoration:none;font-weight:bold;letter-spacing:1px;font-size:13.5px;font-family:' + FONT + '">' + t.ig + '</a></div>' +
    '<p style="margin:16px 0 0;font-size:15px;color:#555;font-family:' + FONT + '">' + t.w_sign + '</p>';
  return { subject: t.w_sub.replace('{name}', name), card: card, footer: orgLine() + legalLine(L) };
}
function welcomeEmail(client) {
  const lang = normLang(client.lang);
  const name = escapeHtml(client.first_name || '');
  const point = client.point === 'shop' ? 'shop' : 'school';
  const p = welcomeParts(lang, point, name);
  return { subject: p.subject, html: mailShell(lang, p.card, p.footer) };
}

async function reviewParts(env, client) {
  const lang = normLang(client.lang);
  const t = COPY[lang];
  const L = LEGAL[lang] || LEGAL.en;
  const name = escapeHtml(client.first_name || '');
  const link = REVIEW_LINKS[client.point] || REVIEW_LINKS.shop;
  const token = await unsubToken(env, client.id);
  const unsubUrl = EMAIL.site + '/unsubscribe?id=' + client.id + '&t=' + token + '&l=' + lang;
  const card = '<div style="text-align:center">' + eyebrowHtml(t.r_eyebrow) + headingHtml(t.r_head.replace('{name}', name)) + '</div>' +
    '<p style="margin:0 0 22px;font-size:16px;line-height:1.55;color:#262626;font-family:' + FONT + '">' + t.r_body + '</p>' +
    mailButton(link, NAVY, '#ffffff', t.r_btn) +
    '<p style="margin:22px 0 0;font-size:15px;color:#555;font-family:' + FONT + '">' + t.r_sign + '</p>';
  const footer = '<div style="text-align:center"><a href="' + IG_URL + '" style="color:#c9c2b4;text-decoration:none;font-weight:bold;letter-spacing:1px;font-size:12.5px;font-family:' + FONT + '">' + t.ig + '</a></div>' +
    '<div style="margin-top:12px">' + orgLine() + '</div>' +
    legalLine(L) +
    '<div style="text-align:center;margin-top:10px"><a href="' + unsubUrl + '" style="color:#6f6a60;text-decoration:none;font-size:11px;font-family:' + FONT + '">' + t.unsub + '</a></div>';
  return { subject: t.r_sub.replace('{name}', name), card: card, footer: footer, unsubUrl: unsubUrl };
}
async function reviewEmail(env, client) {
  const lang = normLang(client.lang);
  const p = await reviewParts(env, client);
  return { subject: p.subject, html: mailShell(lang, p.card, p.footer), unsubUrl: p.unsubUrl };
}

// One-click unsubscribe headers (RFC 8058) for marketing emails (review).
function unsubHeaders(unsubUrl) {
  return { 'List-Unsubscribe': '<' + unsubUrl + '>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
}

async function sendBrevo(env, toEmail, toName, subject, html, headers) {
  if (!env.BREVO_API_KEY) return { skipped: true };
  const payload = {
    sender: { name: EMAIL.from_name, email: EMAIL.from_email },
    to: [{ email: toEmail, name: toName || undefined }],
    replyTo: { email: EMAIL.reply_to, name: EMAIL.from_name },
    subject: subject,
    htmlContent: html
  };
  if (headers) payload.headers = headers;
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json', 'accept': 'application/json' },
    body: JSON.stringify(payload)
  });
  return { ok: res.ok, status: res.status };
}

async function sendWelcome(env, client) {
  const mail = welcomeEmail(client);
  return sendBrevo(env, client.email, client.first_name, mail.subject, mail.html);
}

// Cron: review request to eligible check-ins (2 days old, marketing opt-in,
// not yet sent), only within the Canary daytime window.
async function sendReviewBatch(env) {
  if (!env.BREVO_API_KEY) return;
  const now = new Date();
  let hour;
  try {
    hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Atlantic/Canary', hour: '2-digit', hour12: false }).format(now));
  } catch (e) { hour = now.getUTCHours(); }
  if (hour < REVIEW_HOUR_FROM || hour >= REVIEW_HOUR_TO) return;
  const cutoff = new Date(now.getTime() - REVIEW_DELAY_HOURS * 3600 * 1000).toISOString();          // check-in based
  const retcut = new Date(now.getTime() - REVIEW_AFTER_RETURN_HOURS * 3600 * 1000).toISOString();   // return based
  // School: 48h dal check-in. Shop con materiale: tutto restituito e ultima restituzione
  // passata da almeno REVIEW_AFTER_RETURN_HOURS. Shop senza materiale: fallback a 48h dal check-in.
  const sel = await env.DB.prepare(
    `SELECT c.id, c.first_name, c.email, c.point, c.lang FROM clients c
      WHERE c.review_sent = 0 AND c.marketing_consent = 1 AND c.email IS NOT NULL AND c.email <> ''
        AND (
          (c.point = 'school' AND c.created_at <= ?)
          OR (c.point = 'shop'
              AND EXISTS (SELECT 1 FROM rentals r WHERE r.client_id = c.id)
              AND NOT EXISTS (SELECT 1 FROM rentals r2 WHERE r2.client_id = c.id AND r2.returned = 0)
              AND (SELECT MAX(COALESCE(r3.returned_at, r3.created_at)) FROM rentals r3 WHERE r3.client_id = c.id) <= ?)
          OR (c.point = 'shop'
              AND NOT EXISTS (SELECT 1 FROM rentals r4 WHERE r4.client_id = c.id)
              AND c.created_at <= ?)
        )
      ORDER BY c.created_at ASC LIMIT ?`
  ).bind(cutoff, retcut, cutoff, REVIEW_BATCH).all();
  const rows = (sel && sel.results) || [];
  for (const c of rows) {
    try {
      const mail = await reviewEmail(env, c);
      const r = await sendBrevo(env, c.email, c.first_name, mail.subject, mail.html, unsubHeaders(mail.unsubUrl));
      if (r && r.ok) {
        await env.DB.prepare('UPDATE clients SET review_sent = 1 WHERE id = ?').bind(c.id).run();
      }
    } catch (e) { /* leave review_sent = 0 so it retries next run */ }
  }
}

// GET /unsubscribe?id=..&t=..&l=.. — one-click opt-out of review emails.
async function handleUnsub(request, env) {
  const url = new URL(request.url);
  const id = parseInt(url.searchParams.get('id'), 10);
  const t = url.searchParams.get('t') || '';
  const lang = normLang(url.searchParams.get('l'));
  const m = UNSUB_MSG[lang] || UNSUB_MSG.en;
  let ok = false;
  if (id && t) {
    try { ok = (t === await unsubToken(env, id)); } catch (e) { ok = false; }
    if (ok) { try { await env.DB.prepare('UPDATE clients SET marketing_consent = 0 WHERE id = ?').bind(id).run(); } catch (e) {} }
  }
  const title = ok ? m.t : 'Shaka Fuerte';
  const bodyTxt = ok ? m.b : m.inv;
  const page = '<!doctype html><html lang="' + lang + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>' + title + '</title></head>' +
    '<body style="margin:0;background:#dbe3ea;font-family:Arial,Helvetica,sans-serif;color:#0d141c">' +
    '<div style="max-width:460px;margin:60px auto;padding:0 20px;text-align:center">' +
    '<img src="' + EMAIL.logo + '" alt="Shaka Fuerte" width="110" style="width:110px;height:auto;margin-bottom:18px">' +
    '<h2 style="margin:0 0 10px">' + title + '</h2>' +
    '<p style="color:#465767;font-size:16px">' + bodyTxt + '</p></div></body></html>';
  return new Response(page, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
}

// ---- GET /admin/api/me , /rental/api/me ------------------------------------
function handleMe(request) {
  const u = getUser(request);
  if (!u.role) return json({ error: 'forbidden' }, 403);
  return json({ ok: true, email: u.email, role: u.role });
}

// ---- POST /api/checkin (PUBLIC) --------------------------------------------
async function handleCheckin(request, env, ctx) {
  let data;
  try { data = await request.json(); }
  catch (e) { return json({ error: 'bad_request' }, 400); }

  const ip = request.headers.get('CF-Connecting-IP') || '';

  // 1) Verify Turnstile
  try {
    const verify = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: env.TURNSTILE_SECRET, response: data.turnstileToken || '', remoteip: ip })
    });
    const outcome = await verify.json();
    if (!outcome.success) return json({ error: 'captcha' }, 400);
  } catch (e) {
    return json({ error: 'captcha' }, 400);
  }

  // 2) Validate
  const fields = ['first_name', 'last_name', 'email', 'phone', 'activity'];
  for (const f of fields) {
    if (!data[f] || !String(data[f]).trim()) return json({ error: 'missing_' + f }, 400);
  }
  const email = String(data.email).trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: 'email' }, 400);
  if (!data.waiver_consent || !data.privacy_consent) return json({ error: 'consent' }, 400);
  const activity = ALLOWED_ACTIVITIES.indexOf(data.activity) >= 0 ? data.activity : 'Other';
  const point = ALLOWED_POINTS.indexOf(data.point) >= 0 ? data.point : null;
  const participants = data.participants ? String(data.participants).trim().slice(0, 500) : null;

  // 3) Insert
  const fn = String(data.first_name).trim().slice(0, 80);
  const ln = String(data.last_name).trim().slice(0, 80);
  const phoneV = String(data.phone).trim().slice(0, 40);
  const insRes = await env.DB.prepare(
    `INSERT INTO clients
       (first_name, last_name, email, phone, activity, point, participants,
        marketing_consent, waiver_consent, privacy_consent, review_sent,
        lang, ip, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
  ).bind(
    fn, ln, email.slice(0, 120), phoneV, activity, point, participants,
    data.marketing_consent ? 1 : 0,
    1, 1,
    (data.lang || 'en').slice(0, 5),
    ip,
    new Date().toISOString()
  ).run();

  // Registro: nuovo cliente (via check-in del cliente stesso)
  await logChange(env, null, 'new', 'client', insRes.meta && insRes.meta.last_row_id, insRes.meta && insRes.meta.last_row_id,
    (fn + ' ' + ln).trim(),
    null,
    clientSnap({ first_name: fn, last_name: ln, email: email, phone: phoneV, point: point, activity: activity, participants: participants, marketing_consent: data.marketing_consent ? 1 : 0 }));

  // Welcome email, non-blocking: it never delays or breaks the check-in.
  if (ctx && env.BREVO_API_KEY) {
    ctx.waitUntil(sendWelcome(env, {
      first_name: String(data.first_name).trim().slice(0, 80),
      email: email.slice(0, 120),
      point: point,
      lang: data.lang || 'en'
    }).catch(function () {}));
  }

  return json({ ok: true });
}

// ---- GET clients (check-ins) -----------------------------------------------
async function handleClients(request, env) {
  const u = getUser(request);
  if (!can(u.role, 'checkins_read')) return json({ error: 'forbidden' }, 403);

  const url = new URL(request.url);
  const q = (url.searchParams.get('q') || '').trim();

  const cols = `id, first_name, last_name, email, phone, activity, point, participants,
                marketing_consent, review_sent, lang, created_at, incomplete_notified`;
  let stmt;
  if (q) {
    const like = '%' + q + '%';
    stmt = env.DB.prepare(
      `SELECT ${cols} FROM clients
        WHERE first_name LIKE ? OR last_name LIKE ? OR email LIKE ? OR participants LIKE ?
        ORDER BY created_at DESC LIMIT 2000`
    ).bind(like, like, like, like);
  } else {
    stmt = env.DB.prepare(`SELECT ${cols} FROM clients ORDER BY created_at DESC LIMIT 2000`);
  }
  const { results } = await stmt.all();
  return json({ ok: true, count: results.length, clients: results });
}

// ---- GET rentals -----------------------------------------------------------
async function handleRentalsGet(request, env) {
  const u = getUser(request);
  if (!can(u.role, 'rentals_read')) return json({ error: 'forbidden' }, 403);
  const { results } = await env.DB.prepare(
    `SELECT id, client_id, item, extras, start_at, days, price, paid, notes, returned, returned_at, created_at
       FROM rentals ORDER BY created_at DESC LIMIT 5000`
  ).all();
  return json({ ok: true, rentals: results });
}

// ---- POST rental (insert/update) -------------------------------------------
async function handleRentalSave(request, env) {
  const u = getUser(request);
  if (!can(u.role, 'rentals_write')) return json({ error: 'forbidden' }, 403);
  let d;
  try { d = await request.json(); } catch (e) { return json({ error: 'bad_request' }, 400); }

  const item = RENTAL_ITEMS.indexOf(d.item) >= 0 ? d.item : 'Other';
  const extras = Array.isArray(d.extras) ? d.extras.join(', ') : (d.extras ? String(d.extras) : null);
  const days = Math.min(30, Math.max(1, parseInt(d.days, 10) || 1));
  const price = Math.max(0, parseFloat(d.price) || 0);
  const paid = Math.max(0, parseFloat(d.paid) || 0);
  const notes = d.notes ? String(d.notes).trim().slice(0, 500) : null;
  const returned = d.returned ? 1 : 0;
  const now = new Date().toISOString();
  const start_at = d.start_at ? String(d.start_at) : now;
  const returned_at = returned ? (d.returned_at || now) : null;

  try {
    if (d.id) {
      const rid = parseInt(d.id, 10);
      const before = await env.DB.prepare('SELECT item, extras, start_at, days, price, paid, notes, returned, client_id FROM rentals WHERE id=?').bind(rid).first();
      await env.DB.prepare(
        `UPDATE rentals SET item=?, extras=?, start_at=?, days=?, price=?, paid=?, notes=?, returned=?, returned_at=?
           WHERE id=?`
      ).bind(item, extras, start_at, days, price, paid, notes, returned, returned_at, rid).run();
      const cid = before ? before.client_id : null;
      await logChange(env, request, 'updated', 'rental', rid, cid, await clientNameById(env, cid),
        rentalSnap(before), rentalSnap({ item: item, extras: extras, start_at: start_at, days: days, price: price, paid: paid, notes: notes, returned: returned }));
      return json({ ok: true, id: rid });
    } else {
      const client_id = parseInt(d.client_id, 10);
      if (!client_id) return json({ error: 'missing_client' }, 400);
      const cnt = await env.DB.prepare('SELECT COUNT(*) AS n FROM rentals WHERE client_id=?').bind(client_id).first();
      const action = (cnt && cnt.n > 0) ? 'added' : 'created'; // primo materiale = created, successivi = added
      const res = await env.DB.prepare(
        `INSERT INTO rentals (client_id, item, extras, start_at, days, price, paid, notes, returned, returned_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(client_id, item, extras, start_at, days, price, paid, notes, returned, returned_at, now).run();
      const newId = res.meta && res.meta.last_row_id;
      await logChange(env, request, action, 'rental', newId, client_id, await clientNameById(env, client_id),
        null, rentalSnap({ item: item, extras: extras, start_at: start_at, days: days, price: price, paid: paid, notes: notes, returned: returned }));
      return json({ ok: true, id: newId });
    }
  } catch (e) {
    return json({ error: 'server' }, 500);
  }
}

// ---- POST rental-delete ----------------------------------------------------
async function handleRentalDelete(request, env) {
  const u = getUser(request);
  if (!can(u.role, 'rentals_write')) return json({ error: 'forbidden' }, 403);
  let d;
  try { d = await request.json(); } catch (e) { return json({ error: 'bad_request' }, 400); }
  const id = parseInt(d.id, 10);
  if (!id) return json({ error: 'missing_id' }, 400);
  try {
    const before = await env.DB.prepare('SELECT item, extras, start_at, days, price, paid, notes, returned, client_id FROM rentals WHERE id=?').bind(id).first();
    await env.DB.prepare('DELETE FROM rentals WHERE id=?').bind(id).run();
    const cid = before ? before.client_id : null;
    await logChange(env, request, 'deleted', 'rental', id, cid, await clientNameById(env, cid), rentalSnap(before), null);
    return json({ ok: true });
  } catch (e) { return json({ error: 'server' }, 500); }
}

// ---- Registro modifiche (change log) ---------------------------------------
// Scrive una riga nel log. Non deve mai far fallire l'operazione: tutto in try/catch.
async function logChange(env, request, action, entity, entityId, clientId, clientName, before, after) {
  try {
    const who = (request && getUser(request).email) || 'check-in';
    await env.DB.prepare(
      `INSERT INTO change_log (at, who, action, entity, entity_id, client_id, client_name, before_json, after_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      new Date().toISOString(), who, action, entity,
      entityId != null ? entityId : null,
      clientId != null ? clientId : null,
      clientName || null,
      before ? JSON.stringify(before) : null,
      after ? JSON.stringify(after) : null
    ).run();
  } catch (e) { /* log best-effort, non blocca mai l'operazione */ }
}
function rentalSnap(r) {
  if (!r) return null;
  return { item: r.item, extras: r.extras || '', start_at: r.start_at || '', days: r.days, price: r.price, paid: r.paid, returned: r.returned ? 1 : 0, notes: r.notes || '' };
}
function clientSnap(c) {
  if (!c) return null;
  return { first_name: c.first_name, last_name: c.last_name, email: c.email, phone: c.phone, point: c.point, activity: c.activity, participants: c.participants || '', marketing_consent: c.marketing_consent ? 1 : 0 };
}
async function clientNameById(env, id) {
  try { const c = await env.DB.prepare('SELECT first_name, last_name FROM clients WHERE id=?').bind(id).first();
    return c ? ((c.first_name || '') + ' ' + (c.last_name || '')).trim() : null; } catch (e) { return null; }
}
// GET /admin/api/log : ultime righe del registro (solo owner)
async function handleLogGet(request, env) {
  const u = getUser(request);
  if (u.role !== 'owner') return json({ error: 'forbidden' }, 403);
  try {
    const { results } = await env.DB.prepare(
      `SELECT id, at, who, action, entity, entity_id, client_id, client_name, before_json, after_json
         FROM change_log ORDER BY at DESC, id DESC LIMIT 800`
    ).all();
    return json({ ok: true, log: results || [] });
  } catch (e) { return json({ ok: true, log: [], note: 'table_missing' }); }
}
// Pulizia automatica: elimina le righe piu vecchie di 6 mesi.
async function cleanupLog(env) {
  try {
    const cutoff = new Date(Date.now() - 183 * 24 * 3600 * 1000).toISOString();
    await env.DB.prepare('DELETE FROM change_log WHERE at < ?').bind(cutoff).run();
  } catch (e) {}
}

// ---- Dati di prova (solo owner) --------------------------------------------
// Crea 5 clienti finti (1 scuola, 4 shop) con regole valide, SENZA inviare mail.
// I "Prova" hanno email @example.com (dominio riservato ai test) per riconoscerli.
const SEED_SCHOOL = ['Windsurf lesson', 'Wingfoil lesson'];
// Piano noleggi per i 4 clienti shop (Prova 2..5): stati FISSI per coprire tutti i casi
// (terminato, attivo, da pagare, fuori tempo, raggruppamento). I numeri restano plausibili e fissi;
// resta random solo telefono, lingua, partecipanti, consenso marketing.
// activity = materiale del primo noleggio, cosi in /rental la tendina si precompila gia' giusta.
// startDaysAgo = giorni fa del ritiro; retDaysAgo = giorni fa della restituzione (solo se returned).
const SEED_PLAN = [
  { // Prova 2: restituito ma non pagato -> "Da pagare" (rosso)
    activity: 'Surf rental',
    rentals: [{ item: 'Surf rental', extras: null, days: 2, price: 40, paid: 0, returned: 1, startDaysAgo: 3, retDaysAgo: 1 }]
  },
  { // Prova 3: attivo, ritiro oggi, acconto -> "Attivo / Da pagare"
    activity: 'Kite rental',
    rentals: [{ item: 'Kite rental', extras: 'Harness', days: 3, price: 180, paid: 50, returned: 0, startDaysAgo: 0 }]
  },
  { // Prova 4: due materiali (test raggruppamento) -> windsurf terminato + surf attivo
    activity: 'Windsurf rental',
    rentals: [
      { item: 'Windsurf rental', extras: 'Carbon boom', days: 4, price: 200, paid: 200, returned: 1, startDaysAgo: 6, retDaysAgo: 2 },
      { item: 'Surf rental', extras: null, days: 1, price: 25, paid: 25, returned: 0, startDaysAgo: 0 }
    ]
  },
  { // Prova 5: ritiro 5 giorni fa, non restituito -> "Fuori tempo / Da pagare"
    activity: 'Wingfoil rental',
    rentals: [{ item: 'Wingfoil rental', extras: null, days: 1, price: 60, paid: 20, returned: 0, startDaysAgo: 5 }]
  }
];
async function handleSeedTest(request, env) {
  const u = getUser(request);
  if (u.role !== 'owner') return json({ error: 'forbidden' }, 403);
  const LANGS = ['it', 'en', 'es', 'de'];
  const pick = function (a) { return a[Math.floor(Math.random() * a.length)]; };
  const now = Date.now();
  const DAY = 86400000;
  const iso = function (ms) { return new Date(ms).toISOString(); };
  let created = 0, rentalsCreated = 0;
  for (let i = 1; i <= 5; i++) {
    const isSchool = (i === 1);               // 1 scuola, 4 shop
    const point = isSchool ? 'school' : 'shop';
    const plan = isSchool ? null : SEED_PLAN[i - 2];
    const activity = isSchool ? pick(SEED_SCHOOL) : plan.activity;
    const phone = '+346' + String(Math.floor(10000000 + Math.random() * 89999999));
    const lang = pick(LANGS);
    const participants = String(1 + Math.floor(Math.random() * 4));
    const mk = Math.random() < 0.5 ? 1 : 0;
    const created_at = iso(now + i * 1000);
    try {
      const res = await env.DB.prepare(
        `INSERT INTO clients (first_name, last_name, email, phone, activity, point, participants,
            marketing_consent, waiver_consent, privacy_consent, review_sent, lang, ip, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1, ?, ?, ?)`  // review_sent=1 cosi non riceve neanche la recensione
      ).bind('Prova', String(i), 'prova' + i + '@example.com', phone, activity, point, participants, mk, lang, '', created_at).run();
      const cid = res.meta && res.meta.last_row_id;
      await logChange(env, request, 'new', 'client', cid, cid, 'Prova ' + i, null,
        clientSnap({ first_name: 'Prova', last_name: String(i), email: 'prova' + i + '@example.com', phone: phone, point: point, activity: activity, participants: participants, marketing_consent: mk }));
      created++;
      if (plan) {
        for (let j = 0; j < plan.rentals.length; j++) {
          const p = plan.rentals[j];
          const start_at = iso(now - (p.startDaysAgo || 0) * DAY);
          const returned_at = p.returned ? iso(now - (p.retDaysAgo || 0) * DAY) : null;
          const r = await env.DB.prepare(
            `INSERT INTO rentals (client_id, item, extras, start_at, days, price, paid, notes, returned, returned_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(cid, p.item, p.extras || null, start_at, p.days, p.price, p.paid, null, p.returned ? 1 : 0, returned_at, created_at).run();
          const rid = r.meta && r.meta.last_row_id;
          await logChange(env, request, j === 0 ? 'created' : 'added', 'rental', rid, cid, 'Prova ' + i,
            null, rentalSnap({ item: p.item, extras: p.extras || '', start_at: start_at, days: p.days, price: p.price, paid: p.paid, notes: '', returned: p.returned ? 1 : 0 }));
          rentalsCreated++;
        }
      }
    } catch (e) { /* salta e continua */ }
  }
  return json({ ok: true, created: created, rentals: rentalsCreated });
}
// Elimina tutti i clienti di prova (email @example.com) e i loro noleggi.
async function handleSeedClear(request, env) {
  const u = getUser(request);
  if (u.role !== 'owner') return json({ error: 'forbidden' }, 403);
  try {
    const { results } = await env.DB.prepare(
      "SELECT id, first_name, last_name, email, phone, point, activity, participants, marketing_consent FROM clients WHERE email LIKE '%@example.com'"
    ).all();
    let removed = 0;
    for (const c of (results || [])) {
      await env.DB.prepare('DELETE FROM rentals WHERE client_id=?').bind(c.id).run();
      await env.DB.prepare('DELETE FROM clients WHERE id=?').bind(c.id).run();
      await logChange(env, request, 'deleted', 'client', c.id, c.id, ((c.first_name || '') + ' ' + (c.last_name || '')).trim(), clientSnap(c), null);
      removed++;
    }
    return json({ ok: true, removed: removed });
  } catch (e) { return json({ error: 'server' }, 500); }
}

// ---- POST client-update ----------------------------------------------------
async function handleClientUpdate(request, env) {
  const u = getUser(request);
  if (!can(u.role, 'checkins_write')) return json({ error: 'forbidden' }, 403);
  let d;
  try { d = await request.json(); } catch (e) { return json({ error: 'bad_request' }, 400); }
  const id = parseInt(d.id, 10);
  if (!id) return json({ error: 'missing_id' }, 400);
  const point = (d.point === 'school' || d.point === 'shop') ? d.point : null;
  const activity = String(d.activity || '').trim().slice(0, 60);
  if (!activity) return json({ error: 'missing_activity' }, 400);
  const participants = d.participants ? String(d.participants).trim().slice(0, 500) : null;
  const phone = String(d.phone || '').trim().slice(0, 40);
  try {
    const before = await env.DB.prepare('SELECT first_name, last_name, email, phone, point, activity, participants, marketing_consent FROM clients WHERE id=?').bind(id).first();
    await env.DB.prepare('UPDATE clients SET point=?, activity=?, participants=?, phone=? WHERE id=?')
      .bind(point, activity, participants, phone, id).run();
    const after = before ? Object.assign({}, before, { point: point, activity: activity, participants: participants, phone: phone }) : null;
    const name = before ? ((before.first_name || '') + ' ' + (before.last_name || '')).trim() : null;
    await logChange(env, request, 'updated', 'client', id, id, name, clientSnap(before), clientSnap(after));
    return json({ ok: true });
  } catch (e) { return json({ error: 'server' }, 500); }
}

// ---- POST client-delete (cascade rentals) ----------------------------------
async function handleClientDelete(request, env) {
  const u = getUser(request);
  if (!can(u.role, 'checkins_write')) return json({ error: 'forbidden' }, 403);
  let d;
  try { d = await request.json(); } catch (e) { return json({ error: 'bad_request' }, 400); }
  const id = parseInt(d.id, 10);
  if (!id) return json({ error: 'missing_id' }, 400);
  try {
    const before = await env.DB.prepare('SELECT first_name, last_name, email, phone, point, activity, participants, marketing_consent FROM clients WHERE id=?').bind(id).first();
    await env.DB.prepare('DELETE FROM rentals WHERE client_id=?').bind(id).run();
    await env.DB.prepare('DELETE FROM clients WHERE id=?').bind(id).run();
    const name = before ? ((before.first_name || '') + ' ' + (before.last_name || '')).trim() : null;
    await logChange(env, request, 'deleted', 'client', id, id, name, clientSnap(before), null);
    return json({ ok: true });
  } catch (e) { return json({ error: 'server' }, 500); }
}

// ===== Site settings (opening hours + promo bar) ============================
// Single JSON row in the `settings` table (id = 1). Public read, protected write.
// closedDays: array of weekly closed days, 0 = Sunday ... 6 = Saturday ([] = none).
// closures: holiday periods [{from,to,school,shop}] with from/to inclusive (YYYY-MM-DD).
const DEFAULT_SETTINGS = {
  hours: {
    school: { open: '10:00', close: '17:00', closedDays: [] },
    shop:   { open1: '9:00', close1: '15:00', evening: true, open2: '19:00', close2: '20:30', closedDays: [2] }
  },
  closures: [],
  // Promo online (gestita da /admin/promo). Vale prenotando online almeno minDays giorni
  // prima della lezione. Lo sconto dipende dalla data della lezione: dentro un periodo di
  // highPeriods = alta stagione, altrimenti bassa.
  // seasonsUntil: ultima data per cui le stagioni sono definite (oltre: "confermiamo noi").
  // Nei testi, {pct} diventa la percentuale della stagione e {days} i giorni minimi.
  promo: {
    active: false,
    link: 'school.html#book',
    minDays: 7,
    low: 15,
    high: 10,
    extraLow: true,
    extraHigh: false,
    highPeriods: [],
    seasonsUntil: '',
    text: {
      en: { low:  { text: 'Book online at least {days} days ahead: {pct}% off lessons + 1 hour of beach rental included', cta: 'Book now' },
            high: { text: 'Book online at least {days} days ahead: {pct}% off lessons and courses', cta: 'Book now' } },
      es: { low:  { text: 'Reserva online con al menos {days} días de antelación: {pct}% en clases + 1 hora de alquiler en la playa incluida', cta: 'Reserva ya' },
            high: { text: 'Reserva online con al menos {days} días de antelación: {pct}% en clases y cursos', cta: 'Reserva ya' } },
      it: { low:  { text: 'Prenota online almeno {days} giorni prima: {pct}% sulle lezioni + 1 ora di noleggio in spiaggia inclusa', cta: 'Prenota ora' },
            high: { text: 'Prenota online almeno {days} giorni prima: {pct}% su lezioni e corsi', cta: 'Prenota ora' } },
      de: { low:  { text: 'Mindestens {days} Tage vorher online buchen: {pct}% auf Kurse + 1 Stunde Materialverleih am Strand inklusive', cta: 'Jetzt buchen' },
            high: { text: 'Mindestens {days} Tage vorher online buchen: {pct}% auf Kurse', cta: 'Jetzt buchen' } }
    }
  }
};

function sTime(v, fb) { v = String(v == null ? '' : v).trim().slice(0, 5); return /^\d{1,2}:\d{2}$/.test(v) ? v : fb; }
function sStr(v, max) { return String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim().slice(0, max); }
function sDate(v) { v = String(v == null ? '' : v).trim().slice(0, 10); return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : ''; }
// Accepts an array of day indexes, or a legacy single closedDay int. Returns sorted unique 0..6.
function sDays(v, legacy) {
  var arr = Array.isArray(v) ? v : (legacy != null && legacy >= 0 ? [legacy] : []);
  var out = [], seen = {};
  for (var i = 0; i < arr.length; i++) {
    var n = parseInt(arr[i], 10);
    if (n >= 0 && n <= 6 && !seen[n]) { seen[n] = 1; out.push(n); }
  }
  out.sort(function (a, b) { return a - b; });
  return out;
}
function sClosures(v) {
  if (!Array.isArray(v)) return [];
  var out = [];
  for (var i = 0; i < v.length && out.length < 30; i++) {
    var c = v[i] || {};
    var from = sDate(c.from), to = sDate(c.to);
    if (!from || !to) continue;
    if (from > to) { var t = from; from = to; to = t; }
    var school = !!c.school, shop = !!c.shop;
    if (!school && !shop) continue;
    out.push({ from: from, to: to, school: school, shop: shop });
  }
  return out;
}

// Periodi di alta stagione [{from,to}] con from/to inclusi (YYYY-MM-DD), ordinati per data.
function sPeriods(v) {
  if (!Array.isArray(v)) return [];
  var out = [];
  for (var i = 0; i < v.length && out.length < 60; i++) {
    var c = v[i] || {};
    var from = sDate(c.from), to = sDate(c.to);
    if (!from || !to) continue;
    if (from > to) { var t = from; from = to; to = t; }
    out.push({ from: from, to: to });
  }
  out.sort(function (a, b) { return a.from < b.from ? -1 : (a.from > b.from ? 1 : 0); });
  return out;
}
function sPct(v, fb) { var n = parseInt(v, 10); return (n >= 0 && n <= 50) ? n : fb; }
function sMinDays(v, fb) { var n = parseInt(v, 10); return (n >= 1 && n <= 30) ? n : fb; }
function sBool(v, fb) { return (v === undefined || v === null) ? fb : !!v; }
function sTextPair(src, def) {
  src = src || {};
  return { text: sStr(src.text, 200) || def.text, cta: sStr(src.cta, 40) || def.cta };
}

// Promo pulita. Accetta anche il vecchio formato (text[lg] = {text,cta}): in quel caso
// il testo esistente vale per entrambe le stagioni finché non si salva da /admin/promo.
function cleanPromo(p) {
  var D = DEFAULT_SETTINGS.promo;
  p = p || {};
  var pt = p.text || {};
  var out = {
    active: !!p.active,
    link: sStr(p.link, 200) || D.link,
    minDays: sMinDays(p.minDays, D.minDays),
    low: sPct(p.low, D.low),
    high: sPct(p.high, D.high),
    extraLow: sBool(p.extraLow, D.extraLow),
    extraHigh: sBool(p.extraHigh, D.extraHigh),
    highPeriods: sPeriods(p.highPeriods),
    seasonsUntil: sDate(p.seasonsUntil),
    text: {}
  };
  var langs = ['en', 'es', 'it', 'de'];
  for (var i = 0; i < langs.length; i++) {
    var lg = langs[i], src = pt[lg] || {}, def = D.text[lg];
    var legacy = (!src.low && !src.high && src.text) ? { text: src.text, cta: src.cta } : null;
    out.text[lg] = {
      low: sTextPair(src.low || legacy, def.low),
      high: sTextPair(src.high || legacy, def.high)
    };
  }
  return out;
}

// Build a clean settings object from untrusted input, falling back to defaults.
function cleanSettings(d) {
  var D = DEFAULT_SETTINGS;
  var h = (d && d.hours) || {};
  var sc = h.school || {}, sh = h.shop || {};
  var out = {
    hours: {
      school: {
        open: sTime(sc.open, D.hours.school.open),
        close: sTime(sc.close, D.hours.school.close),
        closedDays: sDays(sc.closedDays, sc.closedDay)
      },
      shop: {
        open1: sTime(sh.open1, D.hours.shop.open1),
        close1: sTime(sh.close1, D.hours.shop.close1),
        evening: !!sh.evening,
        open2: sTime(sh.open2, D.hours.shop.open2),
        close2: sTime(sh.close2, D.hours.shop.close2),
        closedDays: sDays(sh.closedDays, sh.closedDay)
      }
    },
    closures: sClosures(d && d.closures),
    promo: cleanPromo(d && d.promo)
  };
  return out;
}

// Settaggi attuali dal database (puliti), o i valori di default.
async function readSettings(env) {
  try {
    var row = await env.DB.prepare('SELECT data FROM settings WHERE id=1').first();
    if (row && row.data) {
      try { return cleanSettings(JSON.parse(row.data)); } catch (e) { /* fall through */ }
    }
  } catch (e) { /* table may not exist yet */ }
  return cleanSettings(DEFAULT_SETTINGS);
}

async function writeSettings(env, clean, email) {
  await env.DB.prepare(
    'INSERT INTO settings (id, data, updated_at, updated_by) VALUES (1, ?1, ?2, ?3) ' +
    'ON CONFLICT(id) DO UPDATE SET data=?1, updated_at=?2, updated_by=?3'
  ).bind(JSON.stringify(clean), new Date().toISOString(), email).run();
}

async function handleSettingsGet(env) {
  return json(await readSettings(env));
}

// /admin/settings: salva SOLO orari e chiusure. La promo resta quella già salvata.
async function handleSettingsSave(request, env) {
  const u = getUser(request);
  if (!can(u.role, 'settings_write')) return json({ error: 'forbidden' }, 403);
  let d;
  try { d = await request.json(); } catch (e) { return json({ error: 'bad_request' }, 400); }
  try {
    const cur = await readSettings(env);
    const clean = cleanSettings({ hours: d && d.hours, closures: d && d.closures, promo: cur.promo });
    await writeSettings(env, clean, u.email);
    return json({ ok: true, settings: clean });
  } catch (e) { return json({ error: 'server' }, 500); }
}

// /admin/promo: salva SOLO la promo (sconti, stagioni, barra). Orari e chiusure restano.
async function handlePromoSave(request, env) {
  const u = getUser(request);
  if (!can(u.role, 'settings_write')) return json({ error: 'forbidden' }, 403);
  let d;
  try { d = await request.json(); } catch (e) { return json({ error: 'bad_request' }, 400); }
  try {
    const cur = await readSettings(env);
    const clean = cleanSettings({ hours: cur.hours, closures: cur.closures, promo: d && d.promo });
    await writeSettings(env, clean, u.email);
    return json({ ok: true, settings: clean });
  } catch (e) { return json({ error: 'server' }, 500); }
}

// ===== Weekly database backup (copia JSON off-platform via email) ===========
const BACKUP_TO = 'info@shaka-fuerte.com';

function pad2(n) { return ('0' + n).slice(-2); }
function b64utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

// Esporta clients + rentals in un JSON allegato, inviato via Brevo a BACKUP_TO.
async function runBackup(env) {
  if (!env.BREVO_API_KEY) return { ok: false, error: 'no_api_key' };
  try {
    const clients = (await env.DB.prepare('SELECT * FROM clients').all()).results || [];
    const rentals = (await env.DB.prepare('SELECT * FROM rentals').all()).results || [];
    const now = new Date();
    const payload = {
      generated_at: now.toISOString(),
      counts: { clients: clients.length, rentals: rentals.length },
      clients: clients,
      rentals: rentals
    };
    const b64 = b64utf8(JSON.stringify(payload, null, 2));
    const dd = pad2(now.getUTCDate()), mm = pad2(now.getUTCMonth() + 1), yyyy = now.getUTCFullYear();
    const dateStr = dd + '/' + mm + '/' + yyyy;
    const fname = 'shaka-backup-' + yyyy + '-' + mm + '-' + dd + '.txt';
    const html =
      '<p>Backup automatico del database Shaka.</p>' +
      '<p>Data: ' + dateStr + '<br>Clienti: ' + clients.length + '<br>Noleggi: ' + rentals.length + '</p>' +
      '<p>Il file di testo in allegato (contenuto in formato JSON) contiene tutti i record di clienti e noleggi.</p>';
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json', 'accept': 'application/json' },
      body: JSON.stringify({
        sender: { name: EMAIL.from_name, email: EMAIL.from_email },
        to: [{ email: BACKUP_TO }],
        replyTo: { email: EMAIL.reply_to, name: EMAIL.from_name },
        subject: '[Backup Shaka] clienti e noleggi del ' + dateStr,
        htmlContent: html,
        attachment: [{ content: b64, name: fname }]
      })
    });
    if (!res.ok) {
      var detail = '';
      try { detail = (await res.text()).slice(0, 300); } catch (e2) { detail = ''; }
      return { ok: false, status: res.status, brevo: detail, counts: payload.counts };
    }
    try {
      await env.DB.prepare('CREATE TABLE IF NOT EXISTS health_ping (id INTEGER PRIMARY KEY, ts TEXT, last_clients INTEGER, last_rentals INTEGER, last_backup TEXT)').run();
      await env.DB.prepare('INSERT INTO health_ping (id, last_backup) VALUES (1, ?1) ON CONFLICT(id) DO UPDATE SET last_backup=?1').bind(new Date().toISOString()).run();
    } catch (e3) { /* storico backup best effort */ }
    return { ok: true, status: res.status, counts: payload.counts, to: BACKUP_TO };
  } catch (e) { return { ok: false, error: 'server', message: String(e && e.message || e).slice(0, 200) }; }
}

// Avvio manuale del backup (solo owner), per un test immediato: GET /admin/api/backup-now
async function handleBackupNow(request, env) {
  const u = getUser(request);
  if (u.role !== 'owner') return json({ error: 'forbidden' }, 403);
  const r = await runBackup(env);
  return json(r, r.ok ? 200 : 500);
}

// ===== Promemoria shop (staff) ==============================================
const REMIND_TO = 'info@shaka-fuerte.com';

function canaryKey(d) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Atlantic/Canary', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function canaryDay(d) {
  return new Intl.DateTimeFormat('it-IT', { timeZone: 'Atlantic/Canary', weekday: 'short', day: '2-digit', month: '2-digit' }).format(d).replace(/\./g, '');
}
function canaryTime(d) {
  return new Intl.DateTimeFormat('it-IT', { timeZone: 'Atlantic/Canary', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
}
function remEur(n) {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return '€' + String(v).replace(/\.00$/, '');
}
function remEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; });
}
function remTelWa(phone) {
  if (!phone) return '';
  const p = String(phone).replace(/[^0-9]/g, '');
  return '<a href="tel:' + remEsc(phone) + '" style="color:#0a6a72;text-decoration:none;font-weight:bold">Chiama</a>'
    + ' <span style="color:#c7d0d8">·</span> '
    + '<a href="https://wa.me/' + p + '" style="color:#25a35a;text-decoration:none;font-weight:bold">WhatsApp</a>'
    + ' <span style="color:#5a6b7a">· ' + remEsc(phone) + '</span>';
}
function remCard(accent, name, phone, lines) {
  const body = lines.filter(Boolean).map(function (l) { return '<div style="font-size:14px;line-height:1.5;color:#0d141c">' + l + '</div>'; }).join('');
  return '<div style="border-left:4px solid ' + accent + ';background:#f6f8fa;border-radius:8px;padding:12px 14px;margin:10px 0">'
    + '<div style="font-size:16px;font-weight:bold;color:#0d141c;margin-bottom:2px">' + remEsc(name) + '</div>'
    + '<div style="font-size:13px;margin-bottom:6px">' + remTelWa(phone) + '</div>'
    + body + '</div>';
}

// Costruisce e invia la mail promemoria allo staff (info@). Restituzioni di oggi
// + ritiri di domani + prossime 5 prenotazioni. force=true invia anche se vuoto (test).
async function runReminders(env, force) {
  if (!env.BREVO_API_KEY) return { skipped: true, reason: 'no_key' };
  const TEAL = '#0a6a72', ORANGE = '#c2410c', RED = '#b91c1c', MUT = '#5a6b7a';
  const now = new Date();
  const todayK = canaryKey(now);
  const tomorrow = new Date(now.getTime() + 86400000);
  const tomorrowK = canaryKey(tomorrow);

  const rows = (await env.DB.prepare(
    `SELECT r.id, r.client_id, r.item, r.extras, r.start_at, r.days, r.price, r.paid, r.notes, r.returned,
            c.first_name, c.last_name, c.phone
       FROM rentals r LEFT JOIN clients c ON c.id = r.client_id`
  ).all()).results || [];

  const pick = [], ret = [], future = [];
  for (const r of rows) {
    const start = new Date(r.start_at);
    const startK = canaryKey(start);
    const retD = new Date(start.getTime() + (Number(r.days) || 0) * 86400000);
    const retK = canaryKey(retD);
    const name = ((r.first_name || '') + ' ' + (r.last_name || '')).trim() || '—';
    const bal = (Number(r.price) || 0) - (Number(r.paid) || 0);
    const rec = { r: r, name: name, start: start, retD: retD, bal: bal };
    if (!r.returned && retK === todayK) ret.push(rec);
    if (startK === tomorrowK) pick.push(rec);
    else if (!r.returned && startK > tomorrowK) future.push(rec);
  }

  if (!force && pick.length === 0 && ret.length === 0) return { skipped: true, empty: true };

  pick.sort(function (a, b) { return a.start - b.start; });
  ret.sort(function (a, b) { return a.start - b.start; });
  future.sort(function (a, b) { return a.start - b.start; });

  const pickHtml = pick.map(function (x) {
    const r = x.r;
    return remCard(TEAL, x.name, r.phone, [
      '<b>' + remEsc(r.item || '—') + (r.extras ? ' · ' + remEsc(r.extras) : '') + '</b>',
      'Ritiro: <b>' + canaryDay(x.start) + ' ' + canaryTime(x.start) + '</b> · ' + (r.days || 0) + ' giorni (reso ' + canaryDay(x.retD) + ')',
      'Importo: ' + remEur(r.price) + (r.paid ? ' · acconto ' + remEur(r.paid) : '') + (x.bal > 0 ? ' · <span style="color:' + RED + ';font-weight:bold">saldo ' + remEur(x.bal) + '</span>' : ' · <span style="color:' + MUT + '">saldato</span>'),
      r.notes ? '<span style="color:' + MUT + '">Note: ' + remEsc(r.notes) + '</span>' : ''
    ]);
  }).join('');

  const retHtml = ret.map(function (x) {
    const r = x.r;
    return remCard(x.bal > 0 ? RED : ORANGE, x.name, r.phone, [
      '<b>' + remEsc(r.item || '—') + (r.extras ? ' · ' + remEsc(r.extras) : '') + '</b>',
      'Preso il ' + canaryDay(x.start) + ' · ' + (r.days || 0) + ' giorni',
      x.bal > 0
        ? '<span style="color:' + RED + ';font-weight:bold">DA PAGARE: saldo ' + remEur(x.bal) + '</span>' + (r.paid ? ' (acconto ' + remEur(r.paid) + ' su ' + remEur(r.price) + ')' : ' (su ' + remEur(r.price) + ')')
        : 'Saldato ' + remEur(r.price),
      r.notes ? '<span style="color:' + MUT + '">Note: ' + remEsc(r.notes) + '</span>' : ''
    ]);
  }).join('');

  const futHtml = future.slice(0, 5).map(function (x) {
    return '<div style="font-size:14px;padding:7px 0;border-bottom:1px solid #e6ebf0">'
      + '<b style="color:' + TEAL + '">' + canaryDay(x.start) + '</b> · ' + remEsc(x.name)
      + ' <span style="color:' + MUT + '">— ' + remEsc(x.r.item || '') + (x.r.extras ? ' · ' + remEsc(x.r.extras) : '') + '</span></div>';
  }).join('');

  const nPay = ret.filter(function (x) { return x.bal > 0; }).length;
  const snippet = (pick.length ? pick.length + ' ritiri domani' : 'Nessun ritiro domani')
    + ', ' + (ret.length ? ret.length + ' resi oggi' : 'nessun reso oggi')
    + (nPay ? ' (' + nPay + ' da incassare)' : '');

  const sec = function (title, sub, inner, empty) {
    return '<div style="margin:22px 0 4px"><span style="font-size:18px;font-weight:bold;color:#0d141c">' + title + '</span>'
      + ' <span style="font-size:14px;color:' + MUT + '">' + sub + '</span></div>'
      + (inner || '<div style="font-size:14px;color:' + MUT + ';padding:4px 0">' + empty + '</div>');
  };

  const body =
    '<div style="display:none;max-height:0;overflow:hidden;opacity:0">' + remEsc(snippet) + '</div>'
    + '<div style="font-size:15px;color:' + MUT + ';margin-bottom:4px">Promemoria shop · ' + canaryDay(now) + '/' + todayK.slice(0, 4) + '</div>'
    + sec('Ritiri di domani', '· ' + canaryDay(tomorrow), pickHtml, 'Nessun ritiro previsto.')
    + sec('Resi di oggi', '· ' + canaryDay(now), retHtml, 'Nessun reso previsto.')
    + (futHtml ? '<div style="margin:26px 0 4px;border-top:2px solid #e6ebf0;padding-top:16px"><span style="font-size:16px;font-weight:bold;color:#0d141c">Prossime prenotazioni</span> <span style="font-size:14px;color:' + MUT + '">(' + Math.min(future.length, 5) + ')</span></div>' + futHtml : '');

  const html = '<!doctype html><html><body style="margin:0;background:#dbe3ea;font-family:Arial,Helvetica,sans-serif;color:#0d141c">'
    + '<div style="max-width:560px;margin:0 auto;padding:22px 14px">'
    + '<div style="text-align:center;margin-bottom:16px"><img src="' + EMAIL.logo + '" alt="Shaka Fuerte" width="120" style="width:120px;max-width:120px;height:auto"></div>'
    + '<div style="background:#ffffff;border-radius:16px;padding:24px 22px">' + body + '</div>'
    + '<div style="text-align:center;color:#465767;font-size:12px;margin-top:16px;line-height:1.7">Shaka Fuerte SL · Costa Calma, Fuerteventura</div>'
    + '</div></body></html>';

  const subject = 'SHOP: ritiri ' + pick.length + ', resi ' + ret.length;
  const res = await sendBrevo(env, REMIND_TO, 'Shaka Shop', subject, html);
  return { ok: res.ok !== false, status: res.status, pick: pick.length, ret: ret.length, future: Math.min(future.length, 5), to: REMIND_TO };
}

// Avvio manuale (solo owner) per test immediato: GET /admin/api/reminders-now
async function handleRemindersNow(request, env) {
  const u = getUser(request);
  if (u.role !== 'owner') return json({ error: 'forbidden' }, 403);
  const r = await runReminders(env, true);
  return json(r, r.ok === false ? 500 : 200);
}

// ===== Avvisi "cliente da completare" =======================================
// Cliente shop che ha fatto il check-in ma non ha ancora un noleggio: email a info@
// come DIGEST (piu' clienti in una sola mail), ordinati dal piu' vecchio. Scadenze a
// 1, 6, 12, 24 ore dal check-in e poi ogni 6 ore all'infinito, finche' non e' completato.
// clients.incomplete_notified conta gli avvisi gia' mandati (0,1,2,...); il valore -1
// significa "dismesso, non serve noleggio" ed esclude il cliente da avvisi e lista.
const INCOMPLETE_HOURS = [1, 6, 12, 24];   // prime scadenze fisse
const INCOMPLETE_EVERY = 6;                // poi ogni 6 ore

// Quanti avvisi sono dovuti per un cliente vecchio di ageH ore (0,1,2,...).
function incLevel(ageH) {
  if (ageH < INCOMPLETE_HOURS[0]) return 0;
  const last = INCOMPLETE_HOURS[INCOMPLETE_HOURS.length - 1];
  if (ageH < last) { let n = 0; for (const h of INCOMPLETE_HOURS) { if (ageH >= h) n++; } return n; }
  return INCOMPLETE_HOURS.length + Math.floor((ageH - last) / INCOMPLETE_EVERY);
}
function incAgeLabel(ageH) {
  if (ageH < 24) return 'da ' + Math.round(ageH) + 'h';
  const d = Math.floor(ageH / 24);
  return 'da ' + d + (d === 1 ? ' giorno' : ' giorni');
}

// Digest con tutti i clienti incompleti (piu' vecchi in cima).
function buildIncompleteDigest(list) {
  const now = Date.now();
  const rowCard = function (c) {
    const name = ((c.first_name || '') + ' ' + (c.last_name || '')).trim() || 'Cliente';
    const ageH = (now - new Date(c.created_at).getTime()) / 3600000;
    const phone = (c.phone || '').trim();
    const waNum = phone.replace(/[^0-9]/g, '');
    const link = EMAIL.site + '/rental?c=' + c.id;
    const when = new Date(c.created_at);
    return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f3eee4;border:1px solid #e6dfd1;border-radius:12px;margin:0 0 12px"><tr>'
      + '<td style="padding:14px 16px;font-family:' + FONT + '">'
      + '<div style="font-size:16px;font-weight:bold;color:#141414">' + escapeHtml(name) + ' <span style="color:#b07a4f;font-weight:normal;font-size:13px">(' + incAgeLabel(ageH) + ')</span></div>'
      + '<div style="font-size:14px;line-height:1.7;color:#2c2c2c;margin-top:4px">'
      + (phone ? '<b>Telefono:</b> <a href="https://wa.me/' + waNum + '" style="color:#0a6a72;text-decoration:none">' + escapeHtml(phone) + '</a><br>' : '')
      + '<b>Attività:</b> ' + escapeHtml(c.activity || 'n/d') + '<br>'
      + '<b>Check-in:</b> ' + canaryDay(when) + ', ' + canaryTime(when)
      + '</div>'
      + '<div style="margin-top:10px"><a href="' + link + '" style="display:inline-block;background:#273043;color:#fff;text-decoration:none;font-weight:bold;letter-spacing:.5px;text-transform:uppercase;font-size:12.5px;padding:9px 14px;border-radius:8px">Completa il noleggio</a></div>'
      + '</td></tr></table>';
  };
  const n = list.length;
  const intro = (n === 1)
    ? 'C&rsquo;&egrave; <b>1 cliente</b> Shop con il check-in fatto ma senza noleggio registrato.'
    : 'Ci sono <b>' + n + ' clienti</b> Shop con il check-in fatto ma senza noleggio registrato.';
  const card =
    '<div style="font-size:11px;font-weight:bold;letter-spacing:3px;text-transform:uppercase;color:#b07a4f;margin-bottom:8px;font-family:' + FONT + '">Avviso Shop &middot; da completare</div>'
    + '<div style="font-size:28px;font-weight:bold;letter-spacing:.5px;text-transform:uppercase;line-height:1.05;color:#141414;margin:0 0 14px;font-family:' + FONT + '">Clienti da completare</div>'
    + '<p style="font-size:16px;line-height:1.55;margin:0 0 18px;color:#262626;font-family:' + FONT + '">' + intro + '</p>'
    + list.map(rowCard).join('')
    + '<p style="font-size:13px;color:#8a7f6c;margin:16px 0 0;line-height:1.5;font-family:' + FONT + '">Avviso automatico a 1, 6, 12 e 24 ore dal check-in e poi ogni 6 ore, finché il noleggio non viene aggiunto.</p>';
  const footer = '<div style="text-align:center;font-size:11px;font-weight:bold;letter-spacing:2px;text-transform:uppercase;color:#c9c2b4;font-family:' + FONT + '">Shaka Fuerte, avviso automatico</div>';
  const subject = 'SHOP: ' + n + (n === 1 ? ' cliente da completare' : ' clienti da completare');
  return { subject: subject, html: mailShell('it', card, footer) };
}

// Clienti shop incompleti, oltre 1h dal check-in, non dismessi, piu' vecchi in cima.
async function incompleteList(env) {
  const rows = (await env.DB.prepare(
    `SELECT c.id, c.first_name, c.last_name, c.phone, c.activity, c.created_at, c.incomplete_notified
       FROM clients c
      WHERE c.point = 'shop'
        AND c.incomplete_notified >= 0
        AND NOT EXISTS (SELECT 1 FROM rentals r WHERE r.client_id = c.id)
      ORDER BY c.created_at ASC`
  ).all()).results || [];
  const now = Date.now();
  return rows.filter(function (c) { return (now - new Date(c.created_at).getTime()) / 3600000 >= INCOMPLETE_HOURS[0]; });
}

async function runIncompleteAlerts(env) {
  if (!env.BREVO_API_KEY) return { skipped: true, reason: 'no_key' };
  let list;
  try { list = await incompleteList(env); }
  catch (e) { return { skipped: true, reason: 'no_column' }; }
  const now = Date.now();
  const due = list.filter(function (c) {
    const ageH = (now - new Date(c.created_at).getTime()) / 3600000;
    return incLevel(ageH) > (Number(c.incomplete_notified) || 0);
  });
  if (!due.length) return { ok: true, incomplete: list.length, due: 0, sent: 0 };
  const mail = buildIncompleteDigest(list);
  const r = await sendBrevo(env, REMIND_TO, 'Shaka Shop', mail.subject, mail.html);
  for (const c of due) {
    const lvl = incLevel((now - new Date(c.created_at).getTime()) / 3600000);
    try { await env.DB.prepare('UPDATE clients SET incomplete_notified = ? WHERE id = ?').bind(lvl, c.id).run(); } catch (e) {}
  }
  return { ok: !(r && r.ok === false), incomplete: list.length, due: due.length, sent: 1 };
}

// Avvio manuale (solo owner):
//   GET /admin/api/incomplete-now           giro reale (invia se qualcuno e' scaduto)
//   GET /admin/api/incomplete-now?force=1   invia subito il digest attuale, senza toccare le scadenze
//   GET /admin/api/incomplete-now?test=1    invia un digest di esempio (2 clienti finti)
async function handleIncompleteNow(request, env) {
  const u = getUser(request);
  if (u.role !== 'owner') return json({ error: 'forbidden' }, 403);
  const url = new URL(request.url);
  const to = (url.searchParams.get('to') || REMIND_TO).trim();
  if (url.searchParams.get('test') === '1') {
    const sample = [
      { id: 0, first_name: 'Marco', last_name: 'Rossi', phone: '+34 612 345 678', activity: 'Surf rental', created_at: new Date(Date.now() - 26 * 3600000).toISOString() },
      { id: 0, first_name: 'Anna', last_name: 'Bianchi', phone: '+34 698 765 432', activity: 'SUP / Kayak rental', created_at: new Date(Date.now() - 7 * 3600000).toISOString() }
    ];
    const mail = buildIncompleteDigest(sample);
    const r = await sendBrevo(env, to, 'Shaka Shop', mail.subject, mail.html);
    return json({ ok: r.ok !== false, test: true, to: to, status: r.status });
  }
  if (url.searchParams.get('force') === '1') {
    let list;
    try { list = await incompleteList(env); } catch (e) { return json({ skipped: true, reason: 'no_column' }); }
    if (!list.length) return json({ ok: true, forced: true, sent: 0, incomplete: 0 });
    const mail = buildIncompleteDigest(list);
    const r = await sendBrevo(env, to, 'Shaka Shop', mail.subject, mail.html);
    return json({ ok: r.ok !== false, forced: true, sent: 1, incomplete: list.length, status: r.status });
  }
  const r = await runIncompleteAlerts(env);
  return json(r, r.ok === false ? 500 : 200);
}

// Dismiss (solo owner): il cliente non ha davvero noleggiato, stop avvisi (incomplete_notified = -1).
async function handleIncompleteDismiss(request, env) {
  const u = getUser(request);
  if (u.role !== 'owner') return json({ error: 'forbidden' }, 403);
  let id;
  try { const b = await request.json(); id = parseInt(b.id, 10); } catch (e) { id = 0; }
  if (!id) return json({ error: 'bad_id' }, 400);
  const c = await env.DB.prepare('SELECT first_name, last_name FROM clients WHERE id=?').bind(id).first();
  if (!c) return json({ error: 'not_found' }, 404);
  await env.DB.prepare('UPDATE clients SET incomplete_notified = -1 WHERE id = ?').bind(id).run();
  const nm = ((c.first_name || '') + ' ' + (c.last_name || '')).trim();
  try { await logChange(env, request, 'updated', 'client', id, id, nm, { avvisi: 'attivi' }, { avvisi: 'disattivati (non serve noleggio)' }); } catch (e) {}
  return json({ ok: true });
}

// ===== Statistiche ==========================================================
// Paese dal prefisso internazionale del telefono. null se non c'e' prefisso.
function phoneCountry(phone) {
  let p = String(phone || '').trim();
  if (!p) return null;
  if (p.indexOf('00') === 0) p = '+' + p.slice(2);
  if (p.charAt(0) !== '+') return null;
  const d = p.slice(1).replace(/[^0-9]/g, '');
  if (!d) return null;
  const CODES = [
    ['351', 'Portogallo'], ['353', 'Irlanda'], ['352', 'Lussemburgo'], ['354', 'Islanda'],
    ['358', 'Finlandia'], ['420', 'Rep. Ceca'], ['421', 'Slovacchia'], ['385', 'Croazia'],
    ['386', 'Slovenia'], ['372', 'Estonia'], ['371', 'Lettonia'], ['370', 'Lituania'],
    ['359', 'Bulgaria'], ['212', 'Marocco'], ['380', 'Ucraina'],
    ['34', 'Spagna'], ['39', 'Italia'], ['49', 'Germania'], ['44', 'Regno Unito'],
    ['33', 'Francia'], ['31', 'Paesi Bassi'], ['32', 'Belgio'], ['41', 'Svizzera'],
    ['43', 'Austria'], ['45', 'Danimarca'], ['46', 'Svezia'], ['47', 'Norvegia'],
    ['48', 'Polonia'], ['30', 'Grecia'], ['36', 'Ungheria'], ['40', 'Romania'],
    ['90', 'Turchia'], ['61', 'Australia'], ['27', 'Sudafrica'], ['55', 'Brasile'],
    ['52', 'Messico'], ['1', 'USA/Canada'], ['7', 'Russia']
  ];
  let best = null;
  for (const pair of CODES) { if (d.indexOf(pair[0]) === 0 && (!best || pair[0].length > best[0].length)) best = pair; }
  return best ? best[1] : 'Altro';
}

async function handleStats(request, env) {
  const u = getUser(request);
  if (u.role !== 'owner' && u.role !== 'rental') return json({ error: 'forbidden' }, 403);
  const url = new URL(request.url);
  let from = (url.searchParams.get('from') || '').slice(0, 10);
  let to = (url.searchParams.get('to') || '').slice(0, 10);
  const today = new Date();
  const p2 = function (n) { return ('0' + n).slice(-2); };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) from = today.getFullYear() + '-' + p2(today.getMonth() + 1) + '-01';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(to)) to = today.getFullYear() + '-' + p2(today.getMonth() + 1) + '-' + p2(today.getDate());
  const fromISO = from + 'T00:00:00';
  const toISO = to + 'T23:59:59.999';
  let rows;
  try {
    rows = (await env.DB.prepare(
      'SELECT phone, point, activity, participants, created_at FROM clients WHERE created_at >= ? AND created_at <= ? ORDER BY created_at ASC'
    ).bind(fromISO, toISO).all()).results || [];
  } catch (e) { return json({ error: 'db' }, 500); }
  const spanDays = (new Date(toISO).getTime() - new Date(fromISO).getTime()) / 86400000;
  const byMonth = spanDays > 62;
  const bucketKey = function (iso) { const d = new Date(iso); return byMonth ? (d.getFullYear() + '-' + p2(d.getMonth() + 1)) : (d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate())); };
  const trendMap = {}, natMap = {}, svc = { shop: {}, school: {} };
  let cShop = 0, cSchool = 0;
  for (const r of rows) {
    const pt = r.point === 'school' ? 'school' : 'shop';
    if (pt === 'school') cSchool++; else cShop++;
    const bk = bucketKey(r.created_at);
    if (!trendMap[bk]) trendMap[bk] = { shop: 0, school: 0 };
    trendMap[bk][pt]++;
    const country = phoneCountry(r.phone) || 'Senza prefisso';
    natMap[country] = (natMap[country] || 0) + 1;
    const act = r.activity || 'n/d';
    if (!svc[pt][act]) svc[pt][act] = { clients: 0, participants: 0 };
    svc[pt][act].clients++;
    svc[pt][act].participants += (parseInt(r.participants, 10) || 0);
  }
  const trend = Object.keys(trendMap).sort().map(function (k) { return { label: k, shop: trendMap[k].shop, school: trendMap[k].school }; });
  const nationality = Object.keys(natMap).map(function (k) { return { country: k, count: natMap[k] }; }).sort(function (a, b) { return b.count - a.count; });
  const svcArr = function (o) { return Object.keys(o).map(function (k) { return { activity: k, clients: o[k].clients, participants: o[k].participants }; }).sort(function (a, b) { return b.clients - a.clients; }); };
  return json({
    ok: true, from: from, to: to, bucket: byMonth ? 'month' : 'day',
    totals: { all: rows.length, shop: cShop, school: cSchool },
    trend: trend, nationality: nationality,
    services: { shop: svcArr(svc.shop), school: svcArr(svc.school) }
  });
}

// ===== Health check / monitoraggio ==========================================
const HEALTH = {
  whatsapp: 'wa.me/34679561225',
  info_email: 'mailto:info@shaka-fuerte.com',
  home_url: 'https://shaka-fuerte.com/',
  dns: [
    { name: 'brevo1._domainkey.shaka-fuerte.com', type: 'CNAME' },
    { name: 'brevo2._domainkey.shaka-fuerte.com', type: 'CNAME' },
    { name: '_dmarc.shaka-fuerte.com', type: 'TXT', contains: 'v=DMARC1' },
    { name: 'shaka-fuerte.com', type: 'MX' }
  ],
  backup_stale_days: 9,
  count_drop_ratio: 0.5
};

// Query DNS over HTTPS (Cloudflare). Ritorna { ok, answers[] }.
async function doh(name, type) {
  try {
    const r = await fetch('https://cloudflare-dns.com/dns-query?name=' + encodeURIComponent(name) + '&type=' + type, { headers: { accept: 'application/dns-json' } });
    if (!r.ok) return { ok: false, answers: [] };
    const j = await r.json();
    return { ok: j.Status === 0, answers: (j.Answer || []).map(function (a) { return a.data || ''; }) };
  } catch (e) { return { ok: false, answers: [] }; }
}
// Esegue tutti i controlli e ritorna { ok, checks[] }.
async function runHealthChecks(env) {
  const checks = [];
  const add = function (name, ok, detail) { checks.push({ name: name, ok: !!ok, detail: detail || '' }); };

  // 1. D1 lettura + scrittura
  let clients = null, rentals = null;
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS health_ping (id INTEGER PRIMARY KEY, ts TEXT, last_clients INTEGER, last_rentals INTEGER, last_backup TEXT)').run();
    const cRow = await env.DB.prepare('SELECT COUNT(*) AS n FROM clients').first();
    const rRow = await env.DB.prepare('SELECT COUNT(*) AS n FROM rentals').first();
    clients = cRow ? cRow.n : null; rentals = rRow ? rRow.n : null;
    await env.DB.prepare('INSERT INTO health_ping (id, ts) VALUES (1, ?1) ON CONFLICT(id) DO UPDATE SET ts=?1').bind(new Date().toISOString()).run();
    add('D1 database', true, 'clienti ' + clients + ', noleggi ' + rentals);
  } catch (e) { add('D1 database', false, 'errore lettura o scrittura'); }

  // 2. Brevo account raggiungibile e chiave valida
  try {
    if (!env.BREVO_API_KEY) { add('Brevo account', false, 'chiave assente'); }
    else {
      const r = await fetch('https://api.brevo.com/v3/account', { headers: { 'api-key': env.BREVO_API_KEY, accept: 'application/json' } });
      let credits = '';
      try { const j = await r.json(); if (j && j.plan && j.plan.length) { for (let i = 0; i < j.plan.length; i++) { if (j.plan[i].credits != null) { credits = ' crediti ' + j.plan[i].credits; break; } } } } catch (e2) { /* corpo non JSON */ }
      add('Brevo account', r.ok, r.ok ? ('ok' + credits) : ('HTTP ' + r.status));
    }
  } catch (e) { add('Brevo account', false, 'non raggiungibile'); }

  // 3. Secret presenti (non ne espongo il valore)
  add('Secret Turnstile', !!env.TURNSTILE_SECRET, env.TURNSTILE_SECRET ? 'presente' : 'assente');
  add('Secret Brevo', !!env.BREVO_API_KEY, env.BREVO_API_KEY ? 'presente' : 'assente');

  // 4. Record DNS delle email
  for (let i = 0; i < HEALTH.dns.length; i++) {
    const d = HEALTH.dns[i];
    const res = await doh(d.name, d.type);
    let ok = res.ok && res.answers.length > 0;
    if (ok && d.contains) ok = res.answers.join(' ').indexOf(d.contains) >= 0;
    add('DNS ' + d.type + ' ' + d.name, ok, ok ? 'presente' : 'mancante o errato');
  }

  // 5. Contatti nella homepage (serviti direttamente dagli asset, nessun giro di rete)
  try {
    const r = await env.ASSETS.fetch(new Request(HEALTH.home_url));
    const html = r.ok ? await r.text() : '';
    add('WhatsApp in homepage', html.indexOf(HEALTH.whatsapp) >= 0, HEALTH.whatsapp);
    add('Email in homepage', html.indexOf(HEALTH.info_email) >= 0, HEALTH.info_email);
  } catch (e) { add('Contatti in homepage', false, 'homepage non leggibile'); }

  // 6. Guardia crollo conteggi e ultimo backup
  try {
    const prev = await env.DB.prepare('SELECT last_clients, last_backup FROM health_ping WHERE id=1').first();
    const prevClients = prev && prev.last_clients != null ? prev.last_clients : null;
    if (clients != null) {
      let dropOk = true, detail = 'ora ' + clients;
      if (prevClients != null) {
        detail = 'prima ' + prevClients + ', ora ' + clients;
        if (clients === 0 && prevClients > 0) dropOk = false;
        else if (clients < Math.floor(prevClients * HEALTH.count_drop_ratio)) dropOk = false;
      }
      add('Conteggio clienti stabile', dropOk, detail);
      await env.DB.prepare('UPDATE health_ping SET last_clients=?1, last_rentals=?2 WHERE id=1').bind(clients, rentals).run();
    }
    const lastBackup = prev && prev.last_backup ? prev.last_backup : null;
    if (lastBackup) {
      const days = (Date.now() - new Date(lastBackup).getTime()) / 86400000;
      add('Backup recente', days <= HEALTH.backup_stale_days, 'ultimo ' + lastBackup.slice(0, 10) + ', ' + Math.floor(days) + 'g fa');
    } else {
      add('Backup recente', true, 'non ancora registrato');
    }
  } catch (e) { add('Guardia conteggi e backup', false, 'errore'); }

  // Promo online: con la promo attiva, le stagioni devono essere definite per almeno altri 30 giorni.
  try {
    const pr = (await readSettings(env)).promo;
    if (!pr.active) {
      add('Stagioni promo', true, 'promo spenta');
    } else if (!pr.seasonsUntil) {
      add('Stagioni promo', false, 'promo attiva ma stagioni non definite: barra nascosta. Vai su /admin/promo');
    } else {
      let today;
      try { today = new Date().toLocaleDateString('en-CA', { timeZone: 'Atlantic/Canary' }); }
      catch (e) { today = new Date().toISOString().slice(0, 10); }
      const left = Math.round((Date.parse(pr.seasonsUntil + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000);
      const until = pr.seasonsUntil.split('-').reverse().join('/');
      if (left < 0) add('Stagioni promo', false, 'definite solo fino al ' + until + ': barra nascosta. Inserisci i periodi nuovi su /admin/promo');
      else if (left <= 30) add('Stagioni promo', false, 'definite fino al ' + until + ', mancano ' + left + ' giorni. Inserisci i periodi successivi su /admin/promo');
      else add('Stagioni promo', true, 'definite fino al ' + until + ' (' + left + ' giorni)');
    }
  } catch (e) { add('Stagioni promo', false, 'errore lettura impostazioni'); }

  const ok = checks.every(function (c) { return c.ok; });
  return { ok: ok, generated_at: new Date().toISOString(), counts: { clients: clients, rentals: rentals }, checks: checks };
}

// Email di allarme (solo quando qualcosa e rosso), a BACKUP_TO.
async function sendHealthAlert(env, r) {
  if (!env.BREVO_API_KEY) return;
  const bad = r.checks.filter(function (c) { return !c.ok; });
  if (!bad.length) return;
  const rows = bad.map(function (c) { return '<li><b>' + escapeHtml(c.name) + '</b>: ' + escapeHtml(c.detail) + '</li>'; }).join('');
  const html = '<p>Il controllo automatico ha rilevato ' + bad.length + ' problema/i sul sistema Shaka.</p>' +
    '<ul>' + rows + '</ul>' +
    '<p>Dettaglio completo su https://shaka-fuerte.com/admin/api/health</p>';
  try {
    await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json', 'accept': 'application/json' },
      body: JSON.stringify({
        sender: { name: EMAIL.from_name, email: EMAIL.from_email },
        to: [{ email: BACKUP_TO }],
        replyTo: { email: EMAIL.reply_to, name: EMAIL.from_name },
        subject: '[Shaka ALLARME] ' + bad.length + ' controllo/i falliti',
        htmlContent: html
      })
    });
  } catch (e) { /* best effort */ }
}

// Giro giornaliero: controlla, avvisa solo se rosso, e pinga il battito esterno se configurato.
async function runHealthDaily(env) {
  const r = await runHealthChecks(env);
  if (!r.ok) await sendHealthAlert(env, r);
  if (env.HEALTHCHECK_URL) { try { await fetch(env.HEALTHCHECK_URL); } catch (e) { /* battito best effort */ } }
}

// Stato del sistema (solo owner): GET /admin/api/health
async function handleHealth(request, env) {
  const u = getUser(request);
  if (u.role !== 'owner') return json({ error: 'forbidden' }, 403);
  const r = await runHealthChecks(env);
  return json(r, r.ok ? 200 : 503);
}

// Invio di una email di prova (solo owner): GET /admin/api/test-welcome | /admin/api/test-review
// Mail di prova (solo owner): una sola email che impila TUTTE le varianti
// (Shop e School, 4 lingue) cosi da verificarle in un colpo solo.
async function handleTestEmail(request, env, kind) {
  const u = getUser(request);
  if (u.role !== 'owner') return json({ error: 'forbidden' }, 403);
  const url = new URL(request.url);
  const to = (url.searchParams.get('to') || BACKUP_TO).trim();
  const langs = ['it', 'en', 'es', 'de'];
  const points = ['shop', 'school'];
  try {
    let blocks = '';
    let anyUnsub = null;
    for (const pt of points) {
      for (const lg of langs) {
        if (kind === 'review') {
          const p = await reviewParts(env, { id: 0, first_name: 'Test', point: pt, lang: lg });
          blocks += testLabel('Recensione · ' + pt + ' · ' + lg.toUpperCase()) + mailBlock(p.card, p.footer);
          anyUnsub = p.unsubUrl;
        } else {
          const p = welcomeParts(lg, pt, 'Test');
          blocks += testLabel('Benvenuto · ' + pt + ' · ' + lg.toUpperCase()) + mailBlock(p.card, p.footer);
        }
      }
    }
    const subject = '[TEST] ' + (kind === 'review' ? 'Recensione' : 'Benvenuto') + ' · tutte le lingue (shop + school)';
    const hdrs = (kind === 'review' && anyUnsub) ? unsubHeaders(anyUnsub) : undefined;
    const r = await sendBrevo(env, to, 'Test', subject, mailDoc('it', blocks), hdrs);
    return json({ ok: !!(r && r.ok), to: to, kind: kind, status: r && r.status });
  } catch (e) { return json({ ok: false, error: 'server' }, 500); }
}

// ---- Entry -----------------------------------------------------------------
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    const m = request.method;
    try {
      // Public
      if (p === '/api/checkin') {
        if (m !== 'POST') return json({ error: 'method_not_allowed' }, 405);
        return await handleCheckin(request, env, ctx);
      }
      if (p === '/unsubscribe') {
        if (m !== 'GET' && m !== 'POST') return json({ error: 'method_not_allowed' }, 405);
        return await handleUnsub(request, env);
      }
      if (p === '/api/settings') {
        if (m !== 'GET') return json({ error: 'method_not_allowed' }, 405);
        return await handleSettingsGet(env);
      }

      // Admin (behind Access app "Shaka Admin")
      if (p === '/admin/api/me') {
        if (m !== 'GET') return json({ error: 'method_not_allowed' }, 405);
        return handleMe(request);
      }
      if (p === '/admin/api/clients') {
        if (m !== 'GET') return json({ error: 'method_not_allowed' }, 405);
        return await handleClients(request, env);
      }
      if (p === '/admin/api/rentals') {
        if (m !== 'GET') return json({ error: 'method_not_allowed' }, 405);
        return await handleRentalsGet(request, env);
      }
      if (p === '/admin/api/client-update') {
        if (m !== 'POST') return json({ error: 'method_not_allowed' }, 405);
        return await handleClientUpdate(request, env);
      }
      if (p === '/admin/api/client-delete') {
        if (m !== 'POST') return json({ error: 'method_not_allowed' }, 405);
        return await handleClientDelete(request, env);
      }
      if (p === '/admin/api/settings') {
        if (m !== 'POST') return json({ error: 'method_not_allowed' }, 405);
        return await handleSettingsSave(request, env);
      }
      if (p === '/admin/api/promo') {
        if (m !== 'POST') return json({ error: 'method_not_allowed' }, 405);
        return await handlePromoSave(request, env);
      }
      if (p === '/admin/api/backup-now') {
        if (m !== 'GET') return json({ error: 'method_not_allowed' }, 405);
        return await handleBackupNow(request, env);
      }
      if (p === '/admin/api/health') {
        if (m !== 'GET') return json({ error: 'method_not_allowed' }, 405);
        return await handleHealth(request, env);
      }
      if (p === '/admin/api/reminders-now') {
        if (m !== 'GET') return json({ error: 'method_not_allowed' }, 405);
        return await handleRemindersNow(request, env);
      }
      if (p === '/admin/api/incomplete-now') {
        if (m !== 'GET') return json({ error: 'method_not_allowed' }, 405);
        return await handleIncompleteNow(request, env);
      }
      if (p === '/admin/api/incomplete-dismiss') {
        if (m !== 'POST') return json({ error: 'method_not_allowed' }, 405);
        return await handleIncompleteDismiss(request, env);
      }
      if (p === '/admin/api/log') {
        if (m !== 'GET') return json({ error: 'method_not_allowed' }, 405);
        return await handleLogGet(request, env);
      }
      if (p === '/admin/api/seed-test') {
        if (m !== 'POST') return json({ error: 'method_not_allowed' }, 405);
        return await handleSeedTest(request, env);
      }
      if (p === '/admin/api/seed-clear') {
        if (m !== 'POST') return json({ error: 'method_not_allowed' }, 405);
        return await handleSeedClear(request, env);
      }
      if (p === '/admin/api/test-welcome') {
        if (m !== 'GET') return json({ error: 'method_not_allowed' }, 405);
        return await handleTestEmail(request, env, 'welcome');
      }
      if (p === '/admin/api/test-review') {
        if (m !== 'GET') return json({ error: 'method_not_allowed' }, 405);
        return await handleTestEmail(request, env, 'review');
      }
      if (p === '/admin/api/stats') {
        if (m !== 'GET') return json({ error: 'method_not_allowed' }, 405);
        return await handleStats(request, env);
      }

      // Rental (behind Access app "Shaka Rental")
      if (p === '/rental/api/me') {
        if (m !== 'GET') return json({ error: 'method_not_allowed' }, 405);
        return handleMe(request);
      }
      if (p === '/rental/api/clients') {
        if (m !== 'GET') return json({ error: 'method_not_allowed' }, 405);
        return await handleClients(request, env);
      }
      if (p === '/rental/api/rentals') {
        if (m !== 'GET') return json({ error: 'method_not_allowed' }, 405);
        return await handleRentalsGet(request, env);
      }
      if (p === '/rental/api/rental') {
        if (m !== 'POST') return json({ error: 'method_not_allowed' }, 405);
        return await handleRentalSave(request, env);
      }
      if (p === '/rental/api/rental-delete') {
        if (m !== 'POST') return json({ error: 'method_not_allowed' }, 405);
        return await handleRentalDelete(request, env);
      }
    } catch (e) {
      return json({ error: 'server' }, 500);
    }
    return env.ASSETS.fetch(request);
  },

  // Cron Trigger (see wrangler.jsonc): delayed Google-review emails.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendReviewBatch(env));
    // Backup settimanale: lunedi alle 06:00 UTC (il cron ogni 2 ore copre quest'ora).
    const t = new Date(event.scheduledTime || Date.now());
    if (t.getUTCDay() === 1 && t.getUTCHours() === 6) ctx.waitUntil(runBackup(env));
    // Controllo salute giornaliero alle 04:00 UTC (fuori dalla finestra invio recensioni, poche subrequest).
    if (t.getUTCHours() === 4) { ctx.waitUntil(runHealthDaily(env)); ctx.waitUntil(cleanupLog(env)); }
    // Promemoria shop allo staff, sempre a mezzanotte (00:00) locale Canarie tutto l'anno,
    // cosi' e' gia' in casella la mattina presto.
    // Il cron copre lo slot 00:00 UTC (ogni 2h, ora solare = 00:00 Canarie) e 23:00 UTC
    // (trigger dedicato in wrangler, ora legale = 00:00 Canarie). La guardia sull'ora locale
    // garantisce un solo invio al giorno.
    let canaryHour;
    try { canaryHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Atlantic/Canary', hour: '2-digit', hour12: false }).format(t)); }
    catch (e) { canaryHour = t.getUTCHours(); }
    if (canaryHour === 0) ctx.waitUntil(runReminders(env));
    // Avvisi "cliente shop da completare": a ogni giro (cron orario), invia alle scadenze dovute.
    ctx.waitUntil(runIncompleteAlerts(env));
  }
};

const { parsePhoneNumberFromString } = require('libphonenumber-js');
const { zonedParts, wallTimeToUtc, localeFromSettings } = require('./workspaceLocale');
const D = require('./timezoneData');

const { SINGLE_ZONE } = D;
const validZone = (tz) => { try { return typeof tz === 'string' && !!tz && !!new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { return false; } };
const norm = (v) => String(v ?? '').toLowerCase().replace(/[.']/g, '').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();

// "usa", "United States", "us", "IN" -> "US" / "IN"; null when we do not recognise it.
const normalizeCountry = (value) => {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  if (/^[A-Za-z]{2}$/.test(raw)) {
    const code = raw.toUpperCase();
    if (SINGLE_ZONE[code] || D.MULTI_ZONE.has(code)) return code;
  }
  return D.COUNTRY_NAMES[norm(raw)] || null;
};

// Every 1-3 word phrase in a text, e.g. "near new york city" -> near, new, york, city, near new, ...
const phrases = (text) => {
  const words = norm(text).split(' ').filter(Boolean);
  const out = [];
  for (let n = 3; n >= 1; n--) for (let i = 0; i + n <= words.length; i++) out.push(words.slice(i, i + n).join(' '));
  return out;
};

const phoneCountryOf = (phone, defaultCountry) => {
  try { return parsePhoneNumberFromString(String(phone || ''), defaultCountry || undefined)?.country || null; } catch { return null; }
};

// Region (state/province) code for a country, from a free-text name or a short code.
const regionZone = (country, value, { allowCode = true } = {}) => {
  const zones = D.REGION_ZONES[country];
  if (!zones || !value) return null;
  const text = String(value).trim();
  const byName = D.REGION_NAMES[country][norm(text)];
  if (byName) return zones[byName];
  if (allowCode && /^[A-Za-z]{2,3}$/.test(text) && zones[text.toUpperCase()]) return zones[text.toUpperCase()];
  return null;
};

// A free-text place ("Austin, TX 78701", "Flat 4, Bandra, Mumbai") -> whatever it settles.
const detectInText = (texts, countryContext) => {
  const found = { city: null, country: null, region: null };
  for (const text of texts.filter(Boolean)) {
    for (const ph of phrases(text)) {
      if (!found.city && D.CITY_ZONES[ph]) found.city = D.CITY_ZONES[ph];
      if (!found.country && ph !== 'us' && ph !== 'in' && D.COUNTRY_NAMES[ph]) found.country = D.COUNTRY_NAMES[ph];
    }
    // State abbreviations only count as written in capitals and only where the country is already known.
    const ctx = found.country ? [found.country] : countryContext;
    for (const country of ctx) {
      if (found.region || !D.REGION_ZONES[country]) continue;
      for (const ph of phrases(text)) {
        const byName = D.REGION_NAMES[country][ph];
        if (byName) { found.region = { country, zone: D.REGION_ZONES[country][byName] }; break; }
      }
      if (!found.region) for (const m of String(text).matchAll(/\b([A-Z]{2,3})\b/g)) {
        if (D.REGION_ZONES[country][m[1]]) { found.region = { country, zone: D.REGION_ZONES[country][m[1]] }; break; }
      }
    }
    // Without any country hint a full US state name ("Texas") is unambiguous enough.
    if (!found.region && !found.country && !countryContext.length) {
      for (const ph of phrases(text)) {
        const code = D.REGION_NAMES.US[ph];
        if (code) { found.region = { country: 'US', zone: D.REGION_ZONES.US[code] }; break; }
      }
    }
  }
  return found;
};

/**
 * Where is this lead? { timezone, source, country, fallback }
 * source: 'saved' | 'location' | 'region' | 'country' | 'phone' | 'organization'
 * Order: saved zone -> city/state/location -> country(+region) -> phone's country (single-zone countries only) -> workspace zone.
 * A multi-zone country (US, Canada, Australia...) is never guessed from the country or the phone alone.
 */
const resolveLeadTimezone = (lead = {}, settings = {}) => {
  const locale = localeFromSettings(settings);
  const phoneCountry = phoneCountryOf(lead.phone, locale.country);
  const explicitCountry = normalizeCountry(lead.country);

  if (validZone(lead.timezone)) return { timezone: lead.timezone, source: 'saved', country: explicitCountry || phoneCountry, fallback: false };

  const ctx = explicitCountry ? [explicitCountry] : (phoneCountry === 'US' || phoneCountry === 'CA' ? ['US', 'CA'] : phoneCountry ? [phoneCountry] : []);
  const found = detectInText([lead.state, lead.city, lead.location, lead.address], ctx);
  const country = explicitCountry || found.country || found.city?.[0] || found.region?.country || phoneCountry;

  // An explicit state/province field, read in the lead's country.
  if (lead.state) {
    for (const c of explicitCountry ? [explicitCountry] : (found.country ? [found.country] : ctx.length ? ctx : ['US'])) {
      const z = regionZone(c, lead.state);
      if (z) return { timezone: z, source: 'region', country: c, fallback: false };
    }
  }
  if (found.city && (!explicitCountry || found.city[0] === explicitCountry)) return { timezone: found.city[1], source: 'location', country: found.city[0], fallback: false };
  if (found.region && (!explicitCountry || found.region.country === explicitCountry)) return { timezone: found.region.zone, source: 'region', country: found.region.country, fallback: false };

  const single = SINGLE_ZONE[explicitCountry || found.country];
  if (single) return { timezone: single, source: 'country', country: explicitCountry || found.country, fallback: false };
  if (!explicitCountry && !found.country && SINGLE_ZONE[phoneCountry]) return { timezone: SINGLE_ZONE[phoneCountry], source: 'phone', country: phoneCountry, fallback: false };

  return { timezone: locale.timezone, source: 'organization', country: country || null, fallback: true };
};

// The zone as a plain string (used by automation business hours).
const leadTimezone = (lead, settings = {}) => resolveLeadTimezone(lead || {}, settings).timezone;

// Short zone name for a moment: "IST", "GST", "EST"/"EDT" (follows daylight saving for that date).
const zoneAbbreviation = (timezone, at = new Date()) => {
  if (D.ABBREVIATIONS[timezone]) return D.ABBREVIATIONS[timezone];
  try {
    // Each region's own English names zones the way people there write them (AEDT, CET, BST) where en-US prints GMT+n.
    const locale = timezone.startsWith('Australia/') ? 'en-AU' : /^(Europe|Atlantic)\//.test(timezone) ? 'en-GB' : 'en-US';
    return new Intl.DateTimeFormat(locale, { timeZone: timezone, timeZoneName: 'short' }).formatToParts(at).find(p => p.type === 'timeZoneName')?.value || timezone;
  } catch { return timezone; }
};

// What the API attaches to a lead so every screen shows the same zone: { timezone, abbreviation, source, country, fallback }.
const leadTimezoneInfo = (lead, settings = {}, at = new Date()) => {
  const r = resolveLeadTimezone(lead, settings);
  return { ...r, abbreviation: zoneAbbreviation(r.timezone, at) };
};

// The same hours the workspace already uses for automation (Settings > automation business hours), with the same defaults.
const businessWindow = (settings = {}) => ({
  start: settings.automation_business_hours_start || '09:00',
  end: settings.automation_business_hours_end || '20:00',
});

const hhmmOf = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const inWindow = (timezone, { start, end }, now) => { const hhmm = hhmmOf(zonedParts(now, timezone).minutes); return hhmm >= start && hhmm < end; };

// The next moment the window opens in `timezone`: later today if it has not opened yet, otherwise tomorrow.
const nextWindowStart = (timezone, { start, end }, now) => {
  const { date, minutes } = zonedParts(now, timezone);
  const today = wallTimeToUtc(`${date}T${start}`, timezone);
  if (hhmmOf(minutes) >= end) return wallTimeToUtc(`${zonedParts(new Date(today.getTime() + 26 * 60 * 60 * 1000), timezone).date}T${start}`, timezone);
  return today;
};

// null = send now. A Date = hold the step until then. Steps without the flag are never held here.
const deferForStepHours = (step, lead, settings, now = new Date()) => {
  if (!step?.business_hours_only) return null;
  const timezone = leadTimezone(lead, settings);
  const window = businessWindow(settings);
  return inWindow(timezone, window, now) ? null : nextWindowStart(timezone, window, now);
};

// "1 Dec 2026, 1:30 PM IST": a moment in the LEAD's own zone with its abbreviation (for notification and activity text).
// Falls back to the workspace zone, which is then the lead's zone as far as we know.
const formatForLead = (value, lead, settings = {}, opts = { dateStyle: 'medium', timeStyle: 'short' }) => {
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) return 'No date';
  const { timezone, abbreviation } = leadTimezoneInfo(lead, settings, d);
  const { formatWhen } = require('./workspaceLocale');
  const { timeZoneName, ...rest } = opts; // the abbreviation is added by us: Intl prints "GMT+5:30" for India
  return `${formatWhen(d, { timezone, country: localeFromSettings(settings).country }, rest)} ${abbreviation}`;
};

// Tidies the lead's place fields in a request body (in place). Returns an error message, or null when fine.
const cleanPlaceInput = (body) => {
  if (!body) return null;
  for (const key of ['timezone', 'state', 'country']) if (key in body && (body[key] == null || String(body[key]).trim() === '')) body[key] = null;
  if (body.country != null) { body.country = normalizeCountry(body.country); if (!body.country) return 'Country not recognised. Use a country name or 2-letter code.'; }
  if (body.timezone != null && !validZone(String(body.timezone).trim())) return 'Timezone must be a valid IANA name such as America/Chicago.';
  if (body.timezone != null) body.timezone = String(body.timezone).trim();
  if (body.state != null) body.state = String(body.state).trim().slice(0, 100);
  return null;
};

// Attach `lead_timezone` to a row that carries the lead's fields (or a lead_* prefixed join).
// `leadOf` maps a joined row (follow-ups, calls) to the lead's own fields; by default the row IS the lead.
const withLeadTimezone = (row, settings, leadOf = (r) => r) => (row ? { ...row, lead_timezone: leadTimezoneInfo(leadOf(row), settings) } : row);
// A follow-up row joined with its lead (lead_phone + the lead's place columns).
const followupLead = (f) => ({ phone: f.lead_phone, city: f.city, location: f.location, address: f.address, state: f.state, country: f.country, timezone: f.timezone });

module.exports = {
  leadTimezone, resolveLeadTimezone, cleanPlaceInput, followupLead, formatForLead, leadTimezoneInfo, withLeadTimezone, zoneAbbreviation, normalizeCountry, validZone,
  businessWindow, inWindow, nextWindowStart, deferForStepHours, SINGLE_ZONE,
};

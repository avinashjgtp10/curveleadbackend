// Static lookup data for lead timezones. IANA ids only (DST is then automatic).
// Keep in sync with nothing else: the frontend never resolves zones itself, it displays what the API returns.

// Countries that sit in ONE timezone (safe to infer from country alone, or from the phone's country code).
const SINGLE_ZONE = {
  IN: 'Asia/Kolkata', AE: 'Asia/Dubai', SG: 'Asia/Singapore', GB: 'Europe/London', IE: 'Europe/Dublin', SA: 'Asia/Riyadh', QA: 'Asia/Qatar',
  KW: 'Asia/Kuwait', BH: 'Asia/Bahrain', OM: 'Asia/Muscat', PK: 'Asia/Karachi', BD: 'Asia/Dhaka', LK: 'Asia/Colombo', NP: 'Asia/Kathmandu',
  MY: 'Asia/Kuala_Lumpur', TH: 'Asia/Bangkok', VN: 'Asia/Ho_Chi_Minh', PH: 'Asia/Manila', HK: 'Asia/Hong_Kong', JP: 'Asia/Tokyo',
  KR: 'Asia/Seoul', CN: 'Asia/Shanghai', DE: 'Europe/Berlin', FR: 'Europe/Paris', NL: 'Europe/Amsterdam', IT: 'Europe/Rome',
  ES: 'Europe/Madrid', CH: 'Europe/Zurich', BE: 'Europe/Brussels', AT: 'Europe/Vienna', SE: 'Europe/Stockholm', NO: 'Europe/Oslo',
  DK: 'Europe/Copenhagen', PL: 'Europe/Warsaw', ZA: 'Africa/Johannesburg', KE: 'Africa/Nairobi', NG: 'Africa/Lagos', EG: 'Africa/Cairo',
  TR: 'Europe/Istanbul', NZ: 'Pacific/Auckland', IL: 'Asia/Jerusalem', JO: 'Asia/Amman', LB: 'Asia/Beirut', AF: 'Asia/Kabul',
  MV: 'Indian/Maldives', MU: 'Indian/Mauritius',
};

// Countries with several zones: a region (state/province) or city is needed, otherwise we do not guess.
const MULTI_ZONE = new Set(['US', 'CA', 'AU', 'BR', 'RU', 'MX', 'ID', 'KZ', 'MN', 'CD', 'CL', 'PT', 'GL']);

// Names people type -> ISO country code.
const COUNTRY_NAMES = {
  india: 'IN', bharat: 'IN', 'united arab emirates': 'AE', uae: 'AE', emirates: 'AE', dubai: 'AE', 'abu dhabi': 'AE', sharjah: 'AE',
  'united states': 'US', 'united states of america': 'US', usa: 'US', us: 'US', america: 'US',
  'united kingdom': 'GB', uk: 'GB', england: 'GB', scotland: 'GB', wales: 'GB', 'great britain': 'GB',
  canada: 'CA', australia: 'AU', singapore: 'SG', 'saudi arabia': 'SA', ksa: 'SA', qatar: 'QA', kuwait: 'KW', bahrain: 'BH', oman: 'OM',
  pakistan: 'PK', bangladesh: 'BD', 'sri lanka': 'LK', nepal: 'NP', malaysia: 'MY', thailand: 'TH', vietnam: 'VN', philippines: 'PH',
  'hong kong': 'HK', japan: 'JP', 'south korea': 'KR', korea: 'KR', china: 'CN', germany: 'DE', france: 'FR', netherlands: 'NL',
  italy: 'IT', spain: 'ES', switzerland: 'CH', belgium: 'BE', austria: 'AT', sweden: 'SE', norway: 'NO', denmark: 'DK', poland: 'PL',
  ireland: 'IE', 'south africa': 'ZA', kenya: 'KE', nigeria: 'NG', egypt: 'EG', turkey: 'TR', 'new zealand': 'NZ', israel: 'IL',
  brazil: 'BR', russia: 'RU', mexico: 'MX', indonesia: 'ID',
};

const US_STATE_ABBR = { AL: 'America/Chicago', AK: 'America/Anchorage', AZ: 'America/Phoenix', AR: 'America/Chicago', CA: 'America/Los_Angeles',
  CO: 'America/Denver', CT: 'America/New_York', DE: 'America/New_York', DC: 'America/New_York', FL: 'America/New_York', GA: 'America/New_York',
  HI: 'Pacific/Honolulu', ID: 'America/Boise', IL: 'America/Chicago', IN: 'America/Indiana/Indianapolis', IA: 'America/Chicago',
  KS: 'America/Chicago', KY: 'America/New_York', LA: 'America/Chicago', ME: 'America/New_York', MD: 'America/New_York', MA: 'America/New_York',
  MI: 'America/Detroit', MN: 'America/Chicago', MS: 'America/Chicago', MO: 'America/Chicago', MT: 'America/Denver', NE: 'America/Chicago',
  NV: 'America/Los_Angeles', NH: 'America/New_York', NJ: 'America/New_York', NM: 'America/Denver', NY: 'America/New_York',
  NC: 'America/New_York', ND: 'America/Chicago', OH: 'America/New_York', OK: 'America/Chicago', OR: 'America/Los_Angeles', PA: 'America/New_York',
  RI: 'America/New_York', SC: 'America/New_York', SD: 'America/Chicago', TN: 'America/Chicago', TX: 'America/Chicago', UT: 'America/Denver',
  VT: 'America/New_York', VA: 'America/New_York', WA: 'America/Los_Angeles', WV: 'America/New_York', WI: 'America/Chicago', WY: 'America/Denver' };

const US_STATE_NAMES = { alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT', delaware: 'DE',
  'district of columbia': 'DC', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS',
  kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN', mississippi: 'MS',
  missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY',
  'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI',
  'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA', washington: 'WA',
  'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY' };

const CA_PROVINCES = { ON: 'America/Toronto', QC: 'America/Toronto', NS: 'America/Halifax', NB: 'America/Moncton', NL: 'America/St_Johns',
  PE: 'America/Halifax', MB: 'America/Winnipeg', SK: 'America/Regina', AB: 'America/Edmonton', BC: 'America/Vancouver', YT: 'America/Whitehorse',
  NT: 'America/Yellowknife', NU: 'America/Iqaluit' };
const CA_NAMES = { ontario: 'ON', quebec: 'QC', 'nova scotia': 'NS', 'new brunswick': 'NB', newfoundland: 'NL', 'prince edward island': 'PE',
  manitoba: 'MB', saskatchewan: 'SK', alberta: 'AB', 'british columbia': 'BC', yukon: 'YT' };

const AU_STATES = { NSW: 'Australia/Sydney', VIC: 'Australia/Melbourne', QLD: 'Australia/Brisbane', SA: 'Australia/Adelaide', WA: 'Australia/Perth',
  TAS: 'Australia/Hobart', NT: 'Australia/Darwin', ACT: 'Australia/Sydney' };
const AU_NAMES = { 'new south wales': 'NSW', victoria: 'VIC', queensland: 'QLD', 'south australia': 'SA', 'western australia': 'WA', tasmania: 'TAS',
  'northern territory': 'NT', 'australian capital territory': 'ACT' };

// Region tables by country (code -> zone) and the names people write for them.
const REGION_ZONES = { US: US_STATE_ABBR, CA: CA_PROVINCES, AU: AU_STATES };
const REGION_NAMES = { US: US_STATE_NAMES, CA: CA_NAMES, AU: AU_NAMES };

// Cities that decide the zone by themselves (so an address like "Mumbai" or "Austin" works without a country).
// Ambiguous names (Birmingham, Springfield, Portland, London ON...) are left out on purpose.
const CITY_ZONES = {
  // India
  mumbai: ['IN', 'Asia/Kolkata'], delhi: ['IN', 'Asia/Kolkata'], 'new delhi': ['IN', 'Asia/Kolkata'], bangalore: ['IN', 'Asia/Kolkata'],
  bengaluru: ['IN', 'Asia/Kolkata'], hyderabad: ['IN', 'Asia/Kolkata'], chennai: ['IN', 'Asia/Kolkata'], kolkata: ['IN', 'Asia/Kolkata'],
  pune: ['IN', 'Asia/Kolkata'], ahmedabad: ['IN', 'Asia/Kolkata'], jaipur: ['IN', 'Asia/Kolkata'], surat: ['IN', 'Asia/Kolkata'],
  lucknow: ['IN', 'Asia/Kolkata'], nagpur: ['IN', 'Asia/Kolkata'], indore: ['IN', 'Asia/Kolkata'], chandigarh: ['IN', 'Asia/Kolkata'],
  gurgaon: ['IN', 'Asia/Kolkata'], gurugram: ['IN', 'Asia/Kolkata'], noida: ['IN', 'Asia/Kolkata'], kochi: ['IN', 'Asia/Kolkata'],
  nashik: ['IN', 'Asia/Kolkata'], thane: ['IN', 'Asia/Kolkata'], coimbatore: ['IN', 'Asia/Kolkata'], vadodara: ['IN', 'Asia/Kolkata'],
  // Gulf
  dubai: ['AE', 'Asia/Dubai'], 'abu dhabi': ['AE', 'Asia/Dubai'], sharjah: ['AE', 'Asia/Dubai'], ajman: ['AE', 'Asia/Dubai'],
  riyadh: ['SA', 'Asia/Riyadh'], jeddah: ['SA', 'Asia/Riyadh'], doha: ['QA', 'Asia/Qatar'], muscat: ['OM', 'Asia/Muscat'],
  // US
  'new york': ['US', 'America/New_York'], 'new york city': ['US', 'America/New_York'], boston: ['US', 'America/New_York'],
  miami: ['US', 'America/New_York'], atlanta: ['US', 'America/New_York'], philadelphia: ['US', 'America/New_York'], washington: null,
  chicago: ['US', 'America/Chicago'], houston: ['US', 'America/Chicago'], dallas: ['US', 'America/Chicago'], austin: ['US', 'America/Chicago'],
  'san antonio': ['US', 'America/Chicago'], 'los angeles': ['US', 'America/Los_Angeles'], 'san francisco': ['US', 'America/Los_Angeles'],
  'san jose': ['US', 'America/Los_Angeles'], 'san diego': ['US', 'America/Los_Angeles'], seattle: ['US', 'America/Los_Angeles'],
  'las vegas': ['US', 'America/Los_Angeles'], denver: ['US', 'America/Denver'], phoenix: ['US', 'America/Phoenix'],
  honolulu: ['US', 'Pacific/Honolulu'], anchorage: ['US', 'America/Anchorage'], 'el paso': ['US', 'America/Denver'],
  // Canada / Australia
  toronto: ['CA', 'America/Toronto'], vancouver: ['CA', 'America/Vancouver'], montreal: ['CA', 'America/Toronto'], calgary: ['CA', 'America/Edmonton'],
  sydney: ['AU', 'Australia/Sydney'], melbourne: ['AU', 'Australia/Melbourne'], brisbane: ['AU', 'Australia/Brisbane'], perth: ['AU', 'Australia/Perth'],
  adelaide: ['AU', 'Australia/Adelaide'],
  // Elsewhere
  london: ['GB', 'Europe/London'], manchester: ['GB', 'Europe/London'], singapore: ['SG', 'Asia/Singapore'], karachi: ['PK', 'Asia/Karachi'],
  dhaka: ['BD', 'Asia/Dhaka'], colombo: ['LK', 'Asia/Colombo'], kathmandu: ['NP', 'Asia/Kathmandu'], 'kuala lumpur': ['MY', 'Asia/Kuala_Lumpur'],
  bangkok: ['TH', 'Asia/Bangkok'], manila: ['PH', 'Asia/Manila'], tokyo: ['JP', 'Asia/Tokyo'], berlin: ['DE', 'Europe/Berlin'], paris: ['FR', 'Europe/Paris'],
  johannesburg: ['ZA', 'Africa/Johannesburg'], nairobi: ['KE', 'Africa/Nairobi'], lagos: ['NG', 'Africa/Lagos'], cairo: ['EG', 'Africa/Cairo'],
  'sao paulo': ['BR', 'America/Sao_Paulo'], 'mexico city': ['MX', 'America/Mexico_City'], moscow: ['RU', 'Europe/Moscow'], auckland: ['NZ', 'Pacific/Auckland'],
};
for (const k of Object.keys(CITY_ZONES)) if (!CITY_ZONES[k]) delete CITY_ZONES[k];

// Short names for zones where Intl would print "GMT+5:30" instead of the abbreviation people use.
const ABBREVIATIONS = {
  'Asia/Kolkata': 'IST', 'Asia/Dubai': 'GST', 'Asia/Muscat': 'GST', 'Asia/Singapore': 'SGT', 'Asia/Riyadh': 'AST', 'Asia/Qatar': 'AST',
  'Asia/Kuwait': 'AST', 'Asia/Bahrain': 'AST', 'Asia/Karachi': 'PKT', 'Asia/Dhaka': 'BST', 'Asia/Colombo': 'IST', 'Asia/Kathmandu': 'NPT',
  'Asia/Kuala_Lumpur': 'MYT', 'Asia/Bangkok': 'ICT', 'Asia/Ho_Chi_Minh': 'ICT', 'Asia/Manila': 'PHT', 'Asia/Hong_Kong': 'HKT',
  'Asia/Tokyo': 'JST', 'Asia/Seoul': 'KST', 'Asia/Shanghai': 'CST', 'Africa/Johannesburg': 'SAST', 'Africa/Nairobi': 'EAT', 'Africa/Lagos': 'WAT',
  'Africa/Cairo': 'EET', 'Europe/Istanbul': 'TRT', 'Pacific/Honolulu': 'HST',
};

module.exports = { SINGLE_ZONE, MULTI_ZONE, COUNTRY_NAMES, REGION_ZONES, REGION_NAMES, CITY_ZONES, ABBREVIATIONS };

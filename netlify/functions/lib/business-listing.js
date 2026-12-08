'use strict';

// Business Listing Builder: server-side plan catalog, input validation, and
// the paid packet generator. The browser never decides the price, tier limits,
// or what the paid packet contains.

const PRODUCT = 'business-listing-builder';

const PLANS = {
  beginner: {
    id: 'beginner',
    name: 'Beginner',
    price: 67,
    amount: 6700,
    maxLocations: 1,
    priceId: process.env.STRIPE_PRICE_LISTING_BEGINNER || 'price_1UifJkBIJX5f6WmhShNo5xhH',
    support: 'Self-serve packet and FAQ',
  },
  mid: {
    id: 'mid',
    name: 'Mid',
    price: 197,
    amount: 19700,
    maxLocations: 5,
    priceId: process.env.STRIPE_PRICE_LISTING_MID || 'price_1UifKUBIJX5f6WmhjSBIhUpk',
    support: 'Priority email support (48-hour response target)',
  },
  pro: {
    id: 'pro',
    name: 'Professional',
    price: 497,
    amount: 49700,
    maxLocations: 25,
    priceId: process.env.STRIPE_PRICE_LISTING_PRO || 'price_1UifLKBIJX5f6WmhY7pgSYd7',
    support: 'Priority email support (24-hour response target) and a 30-minute onboarding call',
  },
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function planFor(tier) {
  return Object.prototype.hasOwnProperty.call(PLANS, tier) ? PLANS[tier] : null;
}

function cleanLine(value, max = 300) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function cleanBlock(value, max = 2000) {
  return String(value == null ? '' : value)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

function safeUrl(value, { required = false } = {}) {
  const raw = cleanLine(value, 500);
  if (!raw) return required ? '' : '';
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    if (!url.hostname || url.username || url.password) return '';
    return url.toString();
  } catch {
    return '';
  }
}

function normalizeLocation(input) {
  const raw = input && typeof input === 'object' ? input : {};
  return {
    name: cleanLine(raw.name, 160),
    website: safeUrl(raw.website, { required: true }),
    phone: cleanLine(raw.phone, 40),
    email: cleanLine(raw.email, 160),
    address: cleanLine(raw.address, 200),
    city: cleanLine(raw.city, 100),
    state: cleanLine(raw.state, 100),
    zip: cleanLine(raw.zip, 24),
    country: cleanLine(raw.country, 100) || 'United States',
    category: cleanLine(raw.category, 120),
    hours: cleanLine(raw.hours, 300),
    description: cleanBlock(raw.description, 1200),
    services: cleanLine(raw.services, 800),
    facebookPage: safeUrl(raw.facebookPage),
    linkedinPage: safeUrl(raw.linkedinPage),
  };
}

function validateLocations(input, plan) {
  if (!Array.isArray(input) || input.length < 1) {
    return { error: 'Add at least one business location.' };
  }
  if (input.length > plan.maxLocations) {
    return { error: `${plan.name} covers up to ${plan.maxLocations} location${plan.maxLocations === 1 ? '' : 's'}.` };
  }
  const locations = input.map(normalizeLocation);
  for (let i = 0; i < locations.length; i += 1) {
    const location = locations[i];
    const label = `Location ${i + 1}`;
    if (!location.name) return { error: `${label}: add the business name.` };
    if (!location.website) return { error: `${label}: add a valid website URL.` };
    if (!location.phone) return { error: `${label}: add a phone number.` };
    if (!EMAIL_RE.test(location.email)) return { error: `${label}: add a valid business email.` };
    if (!location.category) return { error: `${label}: add a primary category.` };
    if (input[i] && input[i].facebookPage && !location.facebookPage) return { error: `${label}: the Facebook URL is not valid.` };
    if (input[i] && input[i].linkedinPage && !location.linkedinPage) return { error: `${label}: the LinkedIn URL is not valid.` };
  }
  return { locations };
}

function fullAddress(location) {
  return [location.address, location.city, location.state, location.zip, location.country]
    .filter(Boolean)
    .join(', ');
}

function servicesList(location) {
  const items = String(location.services || '')
    .split(/[,;\n]/)
    .map(item => cleanLine(item, 120))
    .filter(Boolean);
  return items.length ? items : [`${location.category} services (add your specific services before publishing)`];
}

function descriptionFor(location) {
  if (location.description) return location.description;
  const area = [location.city, location.state].filter(Boolean).join(', ') || 'your service area';
  return `${location.name} provides ${location.category} services to customers in ${area}. Add what makes your business different, who you help, and how customers can get started. Replace this draft with your own accurate description before publishing.`;
}

function divider(title) {
  return `\n${'='.repeat(78)}\n${title.toUpperCase()}\n${'='.repeat(78)}\n`;
}

function subhead(title) {
  return `\n${title}\n${'-'.repeat(Math.min(78, title.length))}\n`;
}

function googleSteps(location, index) {
  const address = fullAddress(location) || 'Use a service area instead of a street address if customers do not visit you.';
  return `${subhead(`Google Business Profile — ${location.name}`)}
1. Sign in at https://www.google.com/business/ with the Google account that should own this profile. Use a business-owned account, not a personal account you might lose access to.
2. Search for "${location.name}" first. If a profile already exists, claim or request access to it instead of creating a duplicate.
3. Enter the business name exactly as it appears on your signage and website: ${location.name}. Do not add keywords or city names to the name.
4. Choose the closest official primary category to: ${location.category}. Add secondary categories only when they describe work you actually do.
5. Location: ${address}
   If customers visit this location, use the real address. If you travel to customers, define the service area instead. Never use a fake address or a virtual office you do not control.
6. Add the phone number ${location.phone} and the website ${location.website}.
7. Add the hours you can keep accurate: ${location.hours || 'add your current hours before publishing'}. Mark special hours when they differ.
8. Paste the business description from the "Copy-paste assets" section below. Keep it factual and specific.
9. Upload real photos of the business, team, work and location. Use the 12-photo checklist below. Do not present stock photos as your actual storefront or team.
10. Complete the verification method Google offers for this profile. Google may ask for a postcard, phone, email, video or another check; requirements vary. Do not buy or fake verification.

After verification: add services, seed the Q&A section, request reviews from real customers, and publish an update at least monthly. Keep the name, address, phone, hours and website identical everywhere.

Verification note: Google controls the available verification methods and may review the profile again. No tool can bypass that process.`;
}

function bingSteps(location) {
  return `${subhead(`Bing Places — ${location.name}`)}
1. Sign in at https://www.bing.com/forbusiness with the Microsoft account that should own the listing.
2. Search for "${location.name}" before creating anything. Claim an existing listing when one is present.
3. If Bing offers to import from Google Business Profile, use that import and then compare every field rather than assuming it copied correctly.
4. Match the name, address, phone, website and hours to your master record:
   Name: ${location.name}
   Address: ${fullAddress(location) || 'Use the same service-area choice as Google.'}
   Phone: ${location.phone}
   Website: ${location.website}
   Hours: ${location.hours || 'Add your current hours.'}
5. Use the same primary category intent as Google: ${location.category}. Choose Bing's closest official category.
6. Paste the same business description used on Google, or a close variation that stays factually identical.
7. Upload real photos and a logo. Keep the image order consistent with your other profiles.
8. Complete Bing's verification steps. Requirements and review times vary by business and location.
9. After verification, check that the listing appears on Bing Maps and that the phone and website links work.

Verification note: Bing may require its own confirmation. No tool can create a verified listing on your behalf.`;
}

function facebookSteps(location) {
  return `${subhead(`Facebook Business Page — ${location.name}`)}
1. Sign in to the Facebook account that should administer the Page, then open https://www.facebook.com/pages/create.
2. Choose "Business or brand" and enter the exact business name: ${location.name}.
3. Choose the closest category to: ${location.category}. Add a second category only if it is accurate.
4. Add the profile photo (logo) and cover photo. Use real brand assets you have permission to use.
5. Fill in About with the description from the copy-paste section. Add the website ${location.website}, phone ${location.phone}, email ${location.email} and hours.
6. Add the real address or service area. Do not present a stock image as your storefront.
7. Add your services and a few real photos. Keep captions factual.
8. Choose a call-to-action that fits the business, such as "Contact us", "Book now" or "Learn more", and point it at a working page.
9. Add at least one other trusted admin under Page roles. Do not rely on one personal account.
10. Publish a first post that explains what you do, where you serve and how to get started.${location.facebookPage ? `\n\nExisting Page supplied by the owner: ${location.facebookPage}` : '\n\nIf a Page already exists, claim or request access instead of creating a duplicate.'}

Facebook controls Page eligibility, access roles and verification. Follow its current prompts.`;
}

function linkedinSteps(location) {
  return `${subhead(`LinkedIn Company Page — ${location.name}`)}
1. Sign in to LinkedIn and open https://www.linkedin.com/company/setup/new. LinkedIn requires a personal profile and checks Company Page eligibility before creating one.
2. Enter the company name exactly: ${location.name}. Use the legal or trading name your customers recognize.
3. Add the public company URL if LinkedIn offers a choice. Keep it short and recognizable.
4. Add the website ${location.website} and a tagline that says what the business does without keyword stuffing.
5. Write the company description from the copy-paste section. Keep it consistent with Google, Bing and Facebook.
6. Choose the closest industry, company size and company type. Add the location ${fullAddress(location) || 'or your service area'}.
7. Upload the logo and a banner image you have permission to use.
8. Add specialties that match your actual services: ${servicesList(location).join('; ')}.
9. Assign at least one other admin or page manager. Keep access with the business, not only an individual.
10. Publish a first company update. Keep posting useful business updates rather than only promotions.${location.linkedinPage ? `\n\nExisting Company Page supplied by the owner: ${location.linkedinPage}` : '\n\nIf a Company Page already exists, request admin access instead of creating a duplicate.'}

LinkedIn controls eligibility, page access and review. Follow its current prompts.`;
}

function copyAssets(location) {
  const services = servicesList(location).map(item => `- ${item}`).join('\n');
  return `${subhead(`Copy-paste assets — ${location.name}`)}
MASTER NAP RECORD
Business name: ${location.name}
Address: ${fullAddress(location) || 'Service area only — do not invent a street address'}
Phone: ${location.phone}
Email: ${location.email}
Website: ${location.website}
Primary category: ${location.category}
Hours: ${location.hours || 'Add current hours'}

BUSINESS DESCRIPTION
${descriptionFor(location)}

SERVICES
${services}

HOURS
${location.hours || 'Add the hours you can keep accurate, including closed days.'}

SHORT SOCIAL BIO (under 160 characters)
${`${location.name} — ${location.category}${location.city ? ` in ${location.city}` : ''}. ${location.phone}.`}

REVIEW REQUEST — REAL CUSTOMERS ONLY
Do not offer incentives for reviews or ask for a specific rating. Send this only to customers who have actually used the business.

SMS draft:
Hi [customer name], thanks for choosing ${location.name}. If you have a minute, would you share an honest review? ${location.website}

Email subject: How was your experience with ${location.name}?
Email body:
Hi [customer name],

Thank you for choosing ${location.name}. If you have a minute, an honest review helps other customers decide whether we are the right fit. You can leave one here: ${location.website}

No pressure, and thank you for your time.
[Your name]
${location.name}`;
}

function photoChecklist() {
  return `${subhead('12-photo checklist')}
Use real photos of the actual business. Ask permission before showing customers, staff or private property.

[ ] 1. Exterior from the street, with signage visible
[ ] 2. Entrance or reception area
[ ] 3. Interior workspace, dining room, salon floor or service bay
[ ] 4. Team photo in a real work setting
[ ] 5. Owner or manager portrait
[ ] 6. The most common service or product in use
[ ] 7. A close-up of a finished result or product detail
[ ] 8. Tools, equipment or ingredients that show how the work is done
[ ] 9. A customer-safe behind-the-scenes moment
[ ] 10. Parking or access instructions, if useful
[ ] 11. Logo on a clean background for the profile image
[ ] 12. A seasonal or current photo you can refresh this quarter

If you must use stock photography as a placeholder, label it internally and replace it with real photos before publishing. Never imply stock people or buildings are your own.`;
}

function maintenance() {
  return `${subhead('30-day maintenance checklist')}
Week 1
[ ] Confirm every profile is verified and owned by a business-controlled account.
[ ] Check name, address, phone, website, hours and category on all four platforms.
[ ] Test every website and phone link from a logged-out browser.
[ ] Add the remaining real photos and a logo.

Week 2
[ ] Add services and a complete description on each platform.
[ ] Seed the Q&A section with real customer questions and accurate answers.
[ ] Publish one useful update or post.
[ ] Ask five recent customers for honest reviews without offering incentives.

Week 3
[ ] Search the business name and phone number; note any duplicate or incorrect listing.
[ ] Compare the four profiles side by side for NAP consistency.
[ ] Fix the first mismatch you find, then recheck.

Week 4
[ ] Review insights for calls, website clicks, direction requests and searches.
[ ] Refresh one photo or post.
[ ] Record what changed and what to check next month.
[ ] Put the next monthly review on the calendar.`;
}

function midExtras(locations) {
  const rows = locations.map(location => `| ${location.name} | ${fullAddress(location) || '(service area)'} | ${location.phone} | ${location.website} |`).join('\n');
  return `${divider('Mid-tier extras')}
${subhead('Cross-location NAP consistency audit')}
Compare every row against Google, Bing, Facebook, LinkedIn and your website. A mismatch is any difference in name, suite format, phone, website, hours or category wording.

| Location | Address | Phone | Website |
|---|---|---|---|
${rows}

For each mismatch, record:
Platform:
Field:
What the platform says:
What the master record says:
Date corrected:
Who corrected it:

${subhead('Category and service-area strategy')}
For each location, write one primary category and no more than three secondary categories that describe real work. Then write the service area in plain language. Do not add places you cannot actually serve. Review the categories quarterly because platform taxonomies change.

${subhead('Q&A seeding guide')}
Add these questions to each profile and answer them with facts from the master record. Do not invent reviews or pretend a question came from a customer.
1. What services does ${locations[0].name} offer?
2. What areas do you serve?
3. What are your hours?
4. How do I request a quote or appointment?
5. Do you handle [your most common customer situation]?

${subhead('90-day maintenance calendar')}
Days 1–30: verify ownership, complete every field, add photos, publish one post, request five honest reviews.
Days 31–60: check NAP consistency, add services, seed five Q&A items, publish two updates, review insights.
Days 61–90: correct mismatches, refresh photos, ask for another five reviews, review categories and service areas, and write down the next quarter's priorities.

${subhead('Support')}
Priority email support with a 48-hour response target. Use the site contact form and include the order email and the location name.`;
}

function proExtras(locations) {
  const rows = locations.map((location, index) => `${index + 1}. ${location.name} — ${fullAddress(location) || 'service area only'}`).join('\n');
  return `${divider('Professional-tier extras')}
${subhead('Staggered multi-location rollout')}
Create locations in small batches instead of publishing all of them at once. A practical sequence:
Batch 1: the flagship or oldest location.
Batch 2: the next two to three locations after Batch 1 is verified and consistent.
Batch 3: the remaining locations in groups of three to five.
After each batch, check for duplicates, wrong addresses and verification problems before adding more. Platform review times vary. Do not create listings for locations that are not open or cannot be verified.

Locations in this order:
${rows}

${subhead('Location-manager and franchise playbook')}
Owner: controls billing, domain, primary logins and final approval.
Location manager: can update hours, photos, posts and Q&A for one location.
Reviewer: checks NAP, categories, service areas and claims before publishing.
Never share one password across every location. Use platform roles and remove access when a manager leaves.

Before a new location launches:
[ ] Confirm the real address or service area.
[ ] Confirm the phone number routes to the location.
[ ] Add the location to the master record.
[ ] Create or claim Google first, then Bing, Facebook and LinkedIn.
[ ] Match the description and services to the master record.
[ ] Verify ownership and record who verified it.
[ ] Add the location to the NAP audit.

${subhead('AEO visibility guide')}
Make the website and profiles easy for answer engines to understand:
- Use one clear sentence that says what the business does and who it serves.
- Put the city or service area in visible page copy, not only in metadata.
- Answer real customer questions in plain language on the website.
- Add Organization, LocalBusiness and FAQ structured data where accurate.
- Keep name, address, phone, hours and services consistent across the site and profiles.
- Publish useful updates instead of repetitive keyword pages.
- Do not promise that any platform will cite, rank or recommend the business.

${subhead('Citation checklist')}
Start with the platforms that matter for the business category, then expand. Verify each entry against the master record.
[ ] Google Business Profile
[ ] Bing Places
[ ] Facebook Business Page
[ ] LinkedIn Company Page
[ ] Apple Business Connect
[ ] Yelp
[ ] The main industry directory for this category
[ ] The local chamber or business association, if applicable
[ ] The website's contact and location pages

For every citation, record the URL, login owner, date checked and any mismatch.

${subhead('Quarterly audit template')}
Quarter:
Locations reviewed:
1. Are all profiles verified and owned by a business-controlled account?
2. Does every profile match the master NAP record?
3. Are the primary and secondary categories still accurate?
4. Are the hours and holiday hours current?
5. Are there duplicate listings or unclaimed profiles?
6. Are the photos current and real?
7. Are the services and descriptions accurate?
8. Are Q&A items answered?
9. Are review requests going to real customers without incentives?
10. What changed in search or AI answers this quarter, and what will we test next?

${subhead('Onboarding and support')}
Professional includes a 30-minute 1:1 onboarding call and priority email support with a 24-hour response target. Use the contact form and include the order email and the locations you want to review first.`;
}

function buildPacket({ tier, email, locations, orderId, paidAt }) {
  const plan = planFor(tier);
  if (!plan) throw new Error('Unknown Business Listing Builder tier.');
  if (!Array.isArray(locations) || !locations.length) throw new Error('No locations supplied for the packet.');
  const date = paidAt ? new Date(paidAt) : new Date();
  const prepared = Number.isNaN(date.getTime()) ? new Date().toISOString().slice(0, 10) : date.toISOString().slice(0, 10);
  const lines = [];
  lines.push('BUSINESS LISTING BUILDER');
  lines.push('AEO GEO Search · aeogeosearch.com');
  lines.push(`Prepared for: ${email}`);
  lines.push(`Order: ${orderId}`);
  lines.push(`Tier: ${plan.name} ($${plan.price} one-time)`);
  lines.push(`Locations: ${locations.length} of ${plan.maxLocations} allowed`);
  lines.push(`Prepared: ${prepared}`);
  lines.push('');
  lines.push('This packet is a step-by-step guide. It does not create, verify or guarantee any listing. Google, Bing, Facebook and LinkedIn control their own eligibility, verification and review processes. Follow their current prompts and never misrepresent a location.');
  lines.push(divider('Read this first'));
  lines.push('Work one location at a time. Finish and verify Google before moving to Bing, then Facebook, then LinkedIn. Keep a copy of every login and verification record in a business-controlled password manager.');
  lines.push('');
  lines.push('Before you start, have ready:');
  lines.push('[ ] A business-owned Google account');
  lines.push('[ ] A business-owned Microsoft account');
  lines.push('[ ] A business-owned Facebook account and admin');
  lines.push('[ ] A business-owned LinkedIn profile and admin');
  lines.push('[ ] Legal business name, address or service area, phone, email and website');
  lines.push('[ ] Business license, EIN or other documents a platform may request');
  lines.push('[ ] Real photos, logo and permission to use them');
  lines.push('[ ] Access to the website and a way to publish updates');
  lines.push(divider('Master business records'));
  locations.forEach((location, index) => {
    lines.push(`${index + 1}. ${location.name}`);
    lines.push(`   Address: ${fullAddress(location) || 'Service area only'}`);
    lines.push(`   Phone: ${location.phone}`);
    lines.push(`   Email: ${location.email}`);
    lines.push(`   Website: ${location.website}`);
    lines.push(`   Category: ${location.category}`);
    lines.push(`   Hours: ${location.hours || 'Add current hours'}`);
    lines.push(`   Services: ${servicesList(location).join(', ')}`);
    lines.push('');
  });
  locations.forEach((location) => {
    lines.push(divider(`Location packet — ${location.name}`));
    lines.push(googleSteps(location));
    lines.push(bingSteps(location));
    lines.push(facebookSteps(location));
    lines.push(linkedinSteps(location));
    lines.push(copyAssets(location));
    lines.push(photoChecklist());
    lines.push(maintenance());
  });
  if (tier === 'mid' || tier === 'pro') {
    lines.push(midExtras(locations));
  }
  if (tier === 'pro') {
    lines.push(proExtras(locations));
  }
  lines.push(divider('Troubleshooting'));
  lines.push(`Verification stalled: use the platform's help flow and provide the exact documents it requests. Do not open a second listing as a workaround.`);
  lines.push(`A listing is already claimed: use the platform's ownership or access-request process. Do not create a duplicate.`);
  lines.push('A duplicate exists: report it through the platform and keep the record of the report.');
  lines.push('A field will not save: check for unsupported characters, a missing category, or a policy review. Try a plain-text version of the field.');
  lines.push('A location is not open yet: do not publish it. Prepare the master record and wait until the location can be verified.');
  lines.push('A platform changed its interface: follow the current official flow. This packet explains the sequence and the information to provide, not a guaranteed click path.');
  lines.push(divider('Need help?'));
  lines.push('Full Service Business Listing Package: $220/month. The team can claim, correct and maintain listings for you. Start at https://aeogeosearch.com/services or use the contact form at https://aeogeosearch.com/contact.');
  lines.push('');
  lines.push('Support for this packet: use the contact form and include your order email and the location name.');
  lines.push('');
  lines.push('No guarantee of rankings, citations, traffic, verification or revenue. Platform rules and interfaces change without notice.');
  return lines.join('\n');
}

module.exports = {
  PRODUCT,
  PLANS,
  EMAIL_RE,
  planFor,
  cleanLine,
  cleanBlock,
  safeUrl,
  normalizeLocation,
  validateLocations,
  buildPacket,
};

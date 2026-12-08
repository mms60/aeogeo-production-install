'use strict';
// The site already forwards its Netlify contact form to the owner inbox. Audit
// alerts and monthly monitoring summaries use that same channel, so neither
// feature needs a new email provider or another credential.
const OWNER_EMAIL = 'michellesilerschmidt@gmail.com';
const SITE_FORM_URL = 'https://aeogeosearch.com/';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const cleanLine = value => String(value ?? '').replace(/[\r\n]+/g, ' ').trim();

async function lookupCustomerEmail(userId, env = process.env, fetchImpl = fetch) {
  try {
    const url = (env.SUPABASE_URL || '').trim().replace(/\/$/, '');
    const key = (env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    if (!url || !key || !UUID.test(userId || '')) return 'Unavailable (User ID: ' + cleanLine(userId || 'unknown') + ')';
    const headers = {
      apikey: key,
      ...(key.startsWith('sb_secret_') ? {} : {Authorization: 'Bearer ' + key})
    };
    const response = await fetchImpl(url + '/auth/v1/admin/users/' + encodeURIComponent(userId), {
      method: 'GET',
      redirect: 'error',
      headers,
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) return 'Unavailable (User ID: ' + cleanLine(userId) + ')';
    const data = await response.json();
    const email = cleanLine(data?.email || data?.user?.email || '');
    return email || ('Unavailable (User ID: ' + cleanLine(userId) + ')');
  } catch {
    return 'Unavailable (User ID: ' + cleanLine(userId || 'unknown') + ')';
  }
}

async function postOwnerNotice({lastName, message, fetchImpl = fetch}) {
  const fields = {
    'form-name': 'contact',
    firstName: 'AEO GEO Search',
    lastName: cleanLine(lastName || 'Owner notice'),
    email: OWNER_EMAIL,
    phone: '',
    'bot-field': '',
    message: String(message || '')
  };
  const response = await fetchImpl(SITE_FORM_URL, {
    method: 'POST',
    headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams(fields).toString(),
    redirect: 'manual',
    signal: AbortSignal.timeout(10000)
  });
  if (![200, 201, 202, 302, 303].includes(response.status)) {
    throw new Error('Owner notice HTTP ' + response.status);
  }
  if ([302, 303].includes(response.status)) {
    const destination = new URL(response.headers.get('location') || '', SITE_FORM_URL);
    if (destination.origin !== 'https://aeogeosearch.com') {
      throw new Error('Unexpected owner notice redirect');
    }
  }
  return true;
}

module.exports = {OWNER_EMAIL, SITE_FORM_URL, cleanLine, lookupCustomerEmail, postOwnerNotice};

/* AEO GEO AI Content Humanizer: server-side rewrite.
   Sends the passage to the site's serverless endpoint (/.netlify/functions/humanize),
   which holds the AI provider key. No model is downloaded; no text leaves except to that endpoint.
   One free rewrite a week per email address and per IP address; a paid plan removes the weekly limit. */
(function(){
'use strict';
const $ = id => document.getElementById(id);
const input = $('hz-input'), output = $('hz-output'), runBtn = $('hz-run'), cancelBtn = $('hz-cancel');
const copyBtn = $('hz-copy'), regenBtn = $('hz-regenerate'), clearBtn = $('hz-clear');
const status = $('hz-status'), count = $('hz-count'), outCount = $('hz-out-count');
const emailInput = $('hz-email');
const paywall = $('hz-paywall'), paywallClose = $('hz-paywall-close'), paywallReset = $('hz-paywall-reset');
const paywallError = $('hz-paywall-error');
const MAX = 1500, ENDPOINT = 'https://ftwohoenimegsmtliqgz.supabase.co/functions/v1/humanize';
const CHECKOUT = '/.netlify/functions/humanizer-checkout';
// The checkout endpoint opens no payment page until the Stripe webhook is connected.
// Say that in plain words, so a buyer knows why nothing happened and no money moved.
const PAUSED = 'Checkout is paused. We cannot confirm payments yet, so no payment page opens and no money is taken. Please try again later, or use the contact page to place your order.';
const words = v => (String(v || '').trim().match(/[\p{L}\p{N}]+(?:['’.-][\p{L}\p{N}]+)*/gu) || []).length;
const clock = () => Math.floor((Date.now() - startTime) / 1000);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
let controller = null, timer = null, startTime = 0, busy = false, checkoutBusy = false, lastFocus = null;

function setStatus(message, isError) {
  if (!status) return;
  status.textContent = message || '';
  status.setAttribute('role', isError ? 'alert' : 'status');
  status.classList.toggle('hz-error', Boolean(isError));
}
function refreshClearCopy() {
  if (clearBtn) clearBtn.disabled = !input.value && !output.value;
  if (copyBtn) copyBtn.disabled = !output.value;
  if (regenBtn) regenBtn.disabled = !output.value || busy;
}
function updateCount() {
  const n = input.value.length;
  if (count) count.textContent = n.toLocaleString('en-US') + ' / 1,500 characters';
  input.setAttribute('aria-invalid', String(n > MAX));
  refreshClearCopy();
}
function setBusy(next) {
  busy = next;
  if (runBtn) { runBtn.disabled = next; runBtn.textContent = next ? 'Humanizing…' : 'Instant Humanize'; }
  if (cancelBtn) cancelBtn.hidden = !next;
  if (input) input.readOnly = next;
  if (emailInput) emailInput.readOnly = next;
  if (copyBtn) copyBtn.disabled = next || !output.value;
  if (regenBtn) regenBtn.disabled = next || !output.value;
  if (clearBtn) clearBtn.disabled = next || (!input.value && !output.value);
}
function emailValue() {
  return emailInput ? emailInput.value.trim() : '';
}
function requireEmail() {
  const email = emailValue();
  if (!email) {
    setStatus('Enter your email address to use the free rewrite.', true);
    if (emailInput) emailInput.focus();
    return null;
  }
  if (!EMAIL.test(email) || email.length > 254) {
    setStatus('That email address does not look right. Check it and try again.', true);
    if (emailInput) { emailInput.setAttribute('aria-invalid', 'true'); emailInput.focus(); }
    return null;
  }
  if (emailInput) emailInput.setAttribute('aria-invalid', 'false');
  return email;
}
function resetLabel(resetsAt) {
  if (!resetsAt) return 'next Monday';
  const when = new Date(resetsAt);
  if (Number.isNaN(when.getTime())) return 'next Monday';
  const text = when.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  return text || 'next Monday';
}
function openPaywall(resetsAt) {
  if (!paywall) return;
  lastFocus = document.activeElement;
  if (paywallReset) paywallReset.textContent = resetLabel(resetsAt);
  if (paywallError) { paywallError.textContent = ''; paywallError.hidden = true; }
  paywall.hidden = false;
  const first = paywall.querySelector('[data-plan]');
  (paywallClose || first) && (paywallClose || first).focus();
  document.addEventListener('keydown', onPaywallKey);
}
function closePaywall() {
  if (!paywall || paywall.hidden) return;
  paywall.hidden = true;
  document.removeEventListener('keydown', onPaywallKey);
  const back = lastFocus && lastFocus.isConnected ? lastFocus : runBtn;
  back && back.focus();
}
function onPaywallKey(event) {
  if (event.key === 'Escape') { event.preventDefault(); closePaywall(); }
}
function paywallMessage(message) {
  if (!paywallError) return;
  paywallError.textContent = message;
  paywallError.hidden = !message;
  // Keep the message in view: the plan buttons sit at the bottom of a scrolled panel.
  if (message && paywallError.scrollIntoView) paywallError.scrollIntoView({ block: 'nearest' });
}
async function startCheckout(plan, interval) {
  if (checkoutBusy) return;
  const email = requireEmail();
  if (!email) return;
  checkoutBusy = true;
  const buttons = document.querySelectorAll('[data-plan][data-interval]');
  buttons.forEach(btn => { btn.disabled = true; });
  paywallMessage('');
  try {
    const response = await fetch(CHECKOUT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan, interval, email })
    });
    let data = null;
    try { data = await response.json(); } catch (_) { /* handled below */ }
    if (!response.ok || !data || typeof data.url !== 'string') {
      if (data && data.code === 'webhook_not_configured') throw new Error(PAUSED);
      throw new Error((data && data.error) ? data.error : 'Checkout is busy right now. Please try again in a moment.');
    }
    window.location.href = data.url;
  } catch (error) {
    paywallMessage(error.message || 'Checkout is busy right now. Please try again in a moment.');
    checkoutBusy = false;
    buttons.forEach(btn => { btn.disabled = false; });
  }
}
async function humanize() {
  if (busy) return;
  const text = input.value.trim();
  if (!text) { setStatus('Paste your text first, then select Humanize text.', true); input.focus(); return; }
  if (text.length > MAX) { setStatus('That is ' + text.length.toLocaleString('en-US') + ' characters. Shorten it to ' + MAX.toLocaleString('en-US') + ' or fewer, then try again.', true); input.focus(); return; }
  const email = requireEmail();
  if (!email) return;
  startTime = Date.now();
  controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 28000);
  setBusy(true);
  output.value = '';
  if (outCount) outCount.textContent = '0 words';
  setStatus('Working on your server… 0s');
  clearInterval(timer);
  timer = setInterval(() => setStatus('Working on your server… ' + clock() + 's, usually a few seconds. Stop anytime.'), 500);
  try {
    const response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, email }),
      signal: controller.signal
    });
    let data = null;
    try { data = await response.json(); } catch (_) { /* handled below */ }
    if (response.status === 402) {
      const message = 'You have used your free rewrite this week.';
      setStatus(message, true);
      openPaywall(data && data.resets_at);
      return;
    }
    if (!response.ok) {
      const detail = data && data.error ? data.error : 'Please try again in a moment.';
      if (response.status === 429) throw new Error('The service is busy right now (too many requests). Wait a minute and try again.');
      if (response.status === 400) throw new Error(detail);
      if (response.status === 503 || response.status === 502 || response.status === 504) throw new Error('The rewrite service is temporarily unavailable. ' + detail);
      throw new Error(detail);
    }
    const out = (data && typeof data.text === 'string') ? data.text.trim() : '';
    if (!out) throw new Error('The rewrite came back empty. Please try again.');
    output.value = out;
    if (outCount) outCount.textContent = words(out).toLocaleString('en-US') + ' words';
    setStatus('Draft ready in ' + clock() + 's. Check names, numbers, claims and tone against your original before publishing.');
  } catch (error) {
    if (error.name === 'AbortError') setStatus('Stopped. Your original is unchanged.');
    else if (error instanceof TypeError) setStatus('You appear to be offline. Reconnect and try again. Your original is unchanged.', true);
    else setStatus(error.message || 'The rewrite could not be completed. Please try again.', true);
  } finally {
    clearTimeout(timeout);
    clearInterval(timer);
    setBusy(false);
    updateCount();
  }
}
input && input.addEventListener('input', updateCount);
runBtn && runBtn.addEventListener('click', humanize);
regenBtn && regenBtn.addEventListener('click', humanize);
cancelBtn && cancelBtn.addEventListener('click', () => { if (controller) controller.abort(); });
clearBtn && clearBtn.addEventListener('click', () => {
  input.value = '';
  output.value = '';
  if (outCount) outCount.textContent = '0 words';
  setStatus('Cleared. Paste your text to begin.');
  updateCount();
  input.focus();
});
copyBtn && copyBtn.addEventListener('click', async () => {
  const text = output.value;
  if (!text) return;
  try { await navigator.clipboard.writeText(text); setStatus('Draft copied to your clipboard.'); }
  catch (_) {
    output.select();
    const ok = document.execCommand && document.execCommand('copy');
    setStatus(ok ? 'Draft copied to your clipboard.' : 'Copy is unavailable. Your draft is selected, so use your browser copy command.');
  }
});
paywallClose && paywallClose.addEventListener('click', closePaywall);
paywall && paywall.addEventListener('click', event => { if (event.target === paywall) closePaywall(); });
document.querySelectorAll('[data-plan][data-interval]').forEach(button => {
  button.addEventListener('click', () => startCheckout(button.dataset.plan, button.dataset.interval));
});
updateCount();
setStatus('Paste your text to begin. Enter your email, then select Instant Humanize and your draft usually appears within a few seconds.');
window.AEOGEOHumanizerReady = true;
})();

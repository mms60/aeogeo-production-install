(() => {
  'use strict';

  const PLANS = {
    beginner: { name: 'Beginner', amount: 6700, maxLocations: 1 },
    mid: { name: 'Mid', amount: 19700, maxLocations: 5 },
    pro: { name: 'Professional', amount: 49700, maxLocations: 25 },
  };

  const FIELDS = [
    'name', 'website', 'phone', 'email', 'address', 'city', 'state', 'zip',
    'country', 'category', 'hours', 'description', 'services', 'facebookPage', 'linkedinPage',
  ];

  const state = {
    tier: 'beginner',
    locations: [blankLocation()],
    active: 0,
    packet: '',
    paid: false,
  };

  function blankLocation() {
    return {
      name: '', website: '', phone: '', email: '', address: '', city: '',
      state: '', zip: '', country: '', category: '', hours: '', description: '',
      services: '', facebookPage: '', linkedinPage: '',
    };
  }

  function $(id) { return document.getElementById(id); }

  function plan() { return PLANS[state.tier]; }

  function money(cents) {
    return '$' + (cents / 100).toLocaleString('en-US', { maximumFractionDigits: 0 });
  }

  function setStatus(el, message, kind) {
    if (!el) return;
    el.textContent = message || '';
    el.classList.remove('is-error', 'is-ok');
    if (kind) el.classList.add(kind);
  }

  function readForm() {
    const location = {};
    for (const field of FIELDS) {
      const input = $('f_' + field);
      location[field] = input ? input.value.trim() : '';
    }
    state.locations[state.active] = location;
    return location;
  }

  function writeForm(location) {
    for (const field of FIELDS) {
      const input = $('f_' + field);
      if (input) input.value = location[field] || '';
    }
  }

  function websiteProblem(value) {
    if (!value) return 'Website is required.';
    let candidate = value;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) candidate = 'https://' + candidate;
    try {
      const parsed = new URL(candidate);
      if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname.includes('.')) return 'Enter a valid website.';
    } catch {
      return 'Enter a valid website.';
    }
    return '';
  }

  function validateLocations({requireEmail = false} = {}) {
    const max = plan().maxLocations;
    if (state.locations.length > max) {
      return `The ${plan().name} package covers up to ${max} location${max === 1 ? '' : 's'}. Remove a location or choose a larger package.`;
    }
    for (let index = 0; index < state.locations.length; index += 1) {
      const location = state.locations[index];
      const label = `Location ${index + 1}`;
      if (!location.name) return `${label}: enter the business name.`;
      if (!location.phone || location.phone.replace(/\D/g, '').length < 7) return `${label}: enter a valid business phone.`;
      if (requireEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(location.email)) return `${label}: enter a valid business email.`;
      if (!location.category) return `${label}: enter a primary category.`;
      const badWebsite = websiteProblem(location.website);
      if (badWebsite) return `${label}: ${badWebsite}`;
      if (location.facebookPage) {
        const bad = websiteProblem(location.facebookPage);
        if (bad || !/facebook\.com/i.test(location.facebookPage)) return `${label}: enter a valid Facebook Page URL.`;
      }
      if (location.linkedinPage) {
        const bad = websiteProblem(location.linkedinPage);
        if (bad || !/linkedin\.com/i.test(location.linkedinPage)) return `${label}: enter a valid LinkedIn Company Page URL.`;
      }
    }
    return '';
  }

  function renderTabs() {
    const tabs = $('locationTabs');
    if (!tabs) return;
    tabs.replaceChildren();
    state.locations.forEach((location, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'bl-location-tab' + (index === state.active ? ' is-active' : '');
      button.setAttribute('role', 'tab');
      button.setAttribute('aria-selected', index === state.active ? 'true' : 'false');
      button.textContent = location.name ? `${index + 1}. ${location.name}` : `Location ${index + 1}`;
      button.addEventListener('click', () => {
        readForm();
        state.active = index;
        writeForm(state.locations[index]);
        renderTabs();
        renderLimits();
      });
      tabs.append(button);
    });
  }

  function renderLimits() {
    const max = plan().maxLocations;
    const add = $('addLocation');
    const remove = $('removeLocation');
    if (add) {
      add.disabled = state.locations.length >= max;
      add.textContent = state.locations.length >= max ? `Location limit (${max})` : '+ Add location';
    }
    if (remove) remove.disabled = state.locations.length <= 1;
    const meta = $('previewMeta');
    if (meta && !state.paid) meta.textContent = `${plan().name} · ${state.locations.length} location${state.locations.length === 1 ? '' : 's'} · up to ${max} allowed`;
    const button = $('checkoutBtn');
    if (button && !state.packet) button.textContent = `Unlock — ${money(plan().amount)}`;
  }

  function syncTierControls(tier) {
    document.querySelectorAll('[data-tier]').forEach(card => {
      card.classList.toggle('is-selected', card.dataset.tier === tier);
    });
    document.querySelectorAll('[data-select-tier]').forEach(button => {
      const selected = button.dataset.selectTier === tier;
      button.textContent = selected ? `Continue with ${PLANS[tier].name}` : `Select ${PLANS[button.dataset.selectTier].name}`;
      button.setAttribute('aria-pressed', String(selected));
    });
  }

  function selectTier(tier) {
    if (!PLANS[tier] || state.paid) return false;
    readForm();
    if (state.locations.length > PLANS[tier].maxLocations) {
      setStatus($('formStatus'), `${PLANS[tier].name} covers up to ${PLANS[tier].maxLocations} location${PLANS[tier].maxLocations === 1 ? '' : 's'}. Remove extra locations or keep a larger package.`, 'is-error');
      return false;
    }
    state.tier = tier;
    syncTierControls(tier);
    setStatus($('formStatus'), '');
    renderLimits();
    return true;
  }

  function goToCheckout() {
    if (state.paid) {
      setStatus($('paymentStatus'), 'This packet is already unlocked. Your complete packet is shown above.', 'is-ok');
      $('preview').scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    const builder = $('builder');
    if (!builder) return;
    if (validateLocations()) {
      builder.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setStatus($('formStatus'), `${plan().name} selected. Add your business details, then continue to secure checkout.`, 'is-ok');
      const firstEmpty = ['f_name', 'f_website', 'f_phone', 'f_email', 'f_category']
        .map(id => $(id))
        .find(input => input && !input.value.trim());
      if (firstEmpty) setTimeout(() => { try { firstEmpty.focus({ preventScroll: true }); } catch { firstEmpty.focus(); } }, 500);
      return;
    }
    const checkout = $('checkoutBox');
    if (checkout) checkout.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setStatus($('paymentStatus'), `${plan().name} selected. Enter the receipt email and unlock secure checkout.`, 'is-ok');
    const email = $('buyerEmail');
    if (email) setTimeout(() => { try { email.focus({ preventScroll: true }); } catch { email.focus(); } }, 500);
  }

  function buildPreview() {
    const location = state.locations[0];
    const lines = [
      'BUSINESS LISTING BUILDER — FREE PREVIEW',
      '='.repeat(58),
      '',
      `Package: ${plan().name} · ${money(plan().amount)} one-time · up to ${plan().maxLocations} location${plan().maxLocations === 1 ? '' : 's'}`,
      `Locations entered: ${state.locations.length}`,
      '',
      'BUSINESS SNAPSHOT',
      '-'.repeat(58),
      `Business: ${location.name}`,
      `Category: ${location.category}`,
      `Phone: ${location.phone}`,
      `Email: ${location.email || 'Not provided'}`,
      `Website: ${location.website}`,
      `Address: ${[location.address, location.city, location.state, location.zip, location.country].filter(Boolean).join(', ') || 'Not provided'}`,
      `Hours: ${location.hours || 'Not provided'}`,
      `Services: ${location.services || 'Not provided'}`,
      '',
      'WHAT THE COMPLETE PACKET ADDS',
      '-'.repeat(58),
      '[ ] Google Business Profile: create or claim, categories, hours, description, photos and verification.',
      '[ ] Bing Places: claim, import when offered, match the master record and verify.',
      '[ ] Facebook Business Page: create or claim, complete the Page, assign roles and publish.',
      '[ ] LinkedIn Company Page: eligibility, create or request access, assign admins and publish.',
      '[ ] Copy-paste master NAP record, description, services, hours and short social bio.',
      '[ ] Honest review-request drafts and a 12-photo checklist.',
      '[ ] 30-day maintenance checklist for each location.',
      '[ ] Package-specific multi-location and support materials where included.',
      '',
      'The complete packet is delivered after Stripe payment is verified.',
    ];
    if (state.locations.length > 1) {
      lines.splice(18, 0, `Additional locations in this packet: ${state.locations.length - 1} (switch tabs to edit).`);
    }
    return lines.join('\n');
  }

  function updatePreview(options = {}) {
    if (state.paid) {
      setStatus($('formStatus'), 'This packet is already unlocked. Your paid packet is shown below.', 'is-ok');
      $('preview').scrollIntoView({ behavior: 'smooth', block: 'start' });
      return false;
    }
    readForm();
    const problem = validateLocations(options);
    if (problem) {
      setStatus($('formStatus'), problem, 'is-error');
      return false;
    }
    state.packet = '';
    $('preview').textContent = buildPreview();
    $('checkoutBox').hidden = false;
    $('packetActions').hidden = true;
    setStatus($('formStatus'), 'Preview updated. Review it, then unlock the complete packet when ready.', 'is-ok');
    renderLimits();
    renderTabs();
    return true;
  }

  function addLocation() {
    if (state.paid) { goToCheckout(); return; }
    readForm();
    if (state.locations.length >= plan().maxLocations) {
      setStatus($('formStatus'), `${plan().name} covers up to ${plan().maxLocations} location${plan().maxLocations === 1 ? '' : 's'}. Choose a larger package to add more.`, 'is-error');
      return;
    }
    state.locations.push(blankLocation());
    state.active = state.locations.length - 1;
    writeForm(state.locations[state.active]);
    renderTabs();
    renderLimits();
    $('f_name').focus();
  }

  function removeLocation() {
    if (state.paid) { goToCheckout(); return; }
    if (state.locations.length <= 1) return;
    readForm();
    state.locations.splice(state.active, 1);
    state.active = Math.max(0, Math.min(state.active, state.locations.length - 1));
    writeForm(state.locations[state.active]);
    renderTabs();
    renderLimits();
    setStatus($('formStatus'), 'Location removed.', 'is-ok');
  }

  function loadSample() {
    if (state.paid) { goToCheckout(); return; }
    state.tier = 'beginner';
    state.active = 0;
    state.locations = [{
      name: 'Northstar Dental Studio',
      website: 'https://northstardental.example',
      phone: '(512) 555-0147',
      email: 'hello@northstardental.example',
      address: '4801 Sample Avenue, Suite 210',
      city: 'Austin',
      state: 'TX',
      zip: '78751',
      country: 'United States',
      category: 'Dentist',
      hours: 'Mon–Thu 8am–5pm, Fri 8am–2pm',
      description: 'A sample family dental practice used to demonstrate the builder. Replace every field with your real business before checkout.',
      services: 'Cleanings, fillings, crowns, emergency dental care',
      facebookPage: '',
      linkedinPage: '',
    }];
    writeForm(state.locations[0]);
    selectTier('beginner');
    renderTabs();
    renderLimits();
    updatePreview();
    setStatus($('formStatus'), 'Sample business loaded. Replace it with your real details before checkout.', 'is-ok');
  }

  async function checkout() {
    if (!updatePreview({ requireEmail: true })) {
      $('formStatus').scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    const email = ($('buyerEmail').value || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      setStatus($('paymentStatus'), 'Enter a valid email for the receipt and packet access.', 'is-error');
      $('buyerEmail').focus();
      return;
    }
    const button = $('checkoutBtn');
    button.disabled = true;
    setStatus($('paymentStatus'), 'Opening secure Stripe checkout…');
    try {
      const response = await fetch('/.netlify/functions/business-listing-checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tier: state.tier, email, locations: state.locations }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.url) throw new Error(data.error || 'Secure checkout could not be opened.');
      window.location.assign(data.url);
    } catch (error) {
      button.disabled = false;
      setStatus($('paymentStatus'), error.message || 'Secure checkout could not be opened. Please try again.', 'is-error');
    }
  }

  function rememberSession(id) {
    try {
      const key = 'bl_checkout_sessions';
      const list = JSON.parse(localStorage.getItem(key) || '[]').filter(item => item !== id);
      list.unshift(id);
      localStorage.setItem(key, JSON.stringify(list.slice(0, 10)));
      localStorage.setItem('bl_paid_session', id);
    } catch { /* storage may be unavailable */ }
  }

  function savedPaidSession() {
    try { return localStorage.getItem('bl_paid_session') || ''; } catch { return ''; }
  }

  function showPacket(packet, tier, orderId) {
    if (PLANS[tier]) {
      state.tier = tier;
      syncTierControls(tier);
      renderLimits();
    }
    state.packet = packet;
    state.paid = true;
    $('preview').textContent = packet;
    $('checkoutBox').hidden = true;
    $('packetActions').hidden = false;
    const meta = $('previewMeta');
    if (meta) meta.textContent = `${(PLANS[tier] || {}).name || tier} · complete packet · order ${orderId}`;
    setStatus($('paymentStatus'), 'Payment verified. Your complete packet is ready to copy, download or print.', 'is-ok');
    $('preview').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function verifySession(id) {
    setStatus($('paymentStatus'), 'Payment received. Verifying your checkout…');
    try {
      const response = await fetch('/.netlify/functions/business-listing-verify?session_id=' + encodeURIComponent(id), {
        headers: { Accept: 'application/json' },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.paid || !data.packet) throw new Error(data.error || 'The payment could not be verified yet.');
      rememberSession(id);
      showPacket(data.packet, data.tier, data.order_id);
      if (history.replaceState) history.replaceState({}, '', '/business-listing-builder/');
    } catch (error) {
      setStatus($('paymentStatus'), error.message || 'The payment could not be verified yet.', 'is-error');
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'bl-btn bl-btn-secondary';
      retry.textContent = 'Retry verification';
      retry.style.marginTop = '10px';
      retry.addEventListener('click', () => verifySession(id));
      $('paymentStatus').append(document.createTextNode(' '), retry);
    }
  }

  async function copyPacket() {
    if (!state.packet) return;
    try {
      await navigator.clipboard.writeText(state.packet);
      setStatus($('paymentStatus'), 'Complete packet copied to your clipboard.', 'is-ok');
    } catch {
      const area = document.createElement('textarea');
      area.value = state.packet;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      setStatus($('paymentStatus'), ok ? 'Complete packet copied to your clipboard.' : 'Copy was blocked by the browser. Use Download TXT instead.', ok ? 'is-ok' : 'is-error');
    }
  }

  function download(extension, body) {
    if (!state.packet) return;
    const blob = new Blob([body], { type: extension === 'md' ? 'text/markdown;charset=utf-8' : 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `business-listing-packet-${state.tier}.${extension}`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatus($('paymentStatus'), `Packet downloaded as ${extension.toUpperCase()}.`, 'is-ok');
  }

  function bind() {
    $('previewBtn').addEventListener('click', updatePreview);
    $('addLocation').addEventListener('click', addLocation);
    $('removeLocation').addEventListener('click', removeLocation);
    $('sampleBtn').addEventListener('click', loadSample);
    $('checkoutBtn').addEventListener('click', checkout);
    $('copyPacket').addEventListener('click', copyPacket);
    $('downloadTxt').addEventListener('click', () => download('txt', state.packet));
    $('downloadMd').addEventListener('click', () => download('md', '# Business Listing Builder Packet\n\n```\n' + state.packet + '\n```\n'));
    $('printPacket').addEventListener('click', () => window.print());
    document.querySelectorAll('[data-select-tier]').forEach(button => {
      button.addEventListener('click', () => {
        if (state.paid) { goToCheckout(); return; }
        if (selectTier(button.dataset.selectTier)) goToCheckout();
      });
    });
    $('locationForm').addEventListener('submit', event => {
      event.preventDefault();
      updatePreview();
    });
    for (const field of FIELDS) {
      const input = $('f_' + field);
      if (!input) continue;
      input.addEventListener('input', () => {
        if (field === 'name') renderTabs();
      });
    }
  }

  function init() {
    bind();
    writeForm(state.locations[0]);
    renderTabs();
    selectTier(state.tier);
    $('checkoutBtn').textContent = `Unlock — ${money(plan().amount)}`;
    const params = new URLSearchParams(window.location.search);
    const session = params.get('session_id');
    if (params.get('checkout') === 'cancelled') {
      setStatus($('paymentStatus'), 'Checkout was cancelled. Your details are still here when you are ready.', 'is-error');
    }
    if (session && /^cs_(test|live)_[A-Za-z0-9_-]{8,}$/.test(session)) {
      verifySession(session);
    } else {
      const saved = savedPaidSession();
      if (saved && /^cs_(test|live)_[A-Za-z0-9_-]{8,}$/.test(saved)) verifySession(saved);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();

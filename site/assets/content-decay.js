'use strict';
// Content Decay Predictor - free scan page and buyer entry point.
//
// Talks only to content-decay-api. The API returns an unguessable public token
// for the scan; per-page detail and findings are never present in these
// responses, so this page cannot display them even if it asked.
//
// The paid report is never rendered here. Checkout redirects to Stripe, the
// return URL asks the server to confirm the session, and the findings live on
// the separate report page behind the server's entitlement check.

(() => {
  const ENDPOINT = '/.netlify/functions/content-decay-api';
  const POLL_MS = 2000;
  const MAX_WAIT_MS = 120000;

  const form = document.getElementById('cd-form');
  const input = document.getElementById('cd-url');
  const submit = document.getElementById('cd-submit');
  const status = document.getElementById('cd-status');
  const results = document.getElementById('cd-results');
  const scope = document.getElementById('cd-scope');
  const metrics = document.getElementById('cd-metrics');
  const note = document.getElementById('cd-note');
  if (!form || !input || !submit || !status || !results) return;

  // ---- Paid report -------------------------------------------------------
  const offer = document.getElementById('cd-offer');
  const buy = document.getElementById('cd-buy');
  const buyStatus = document.getElementById('cd-buy-status');
  const offerHost = document.getElementById('cd-offer-host');
  let currentScanId = null;
  let pendingConfirm = null;
  let checkoutBusy = false;
  // When the Stripe session behind the continue button stops taking payments.
  // Zero means there is no continue link on screen.
  let pendingUntil = 0;
  // Set once the buyer is known to hold an unspent $49 credit, so the page can
  // show it instead of starting a second payment.
  let creditReady = null;
  // The credit-offered event describes a state the page shows, not a click, so
  // it is recorded once per visit even when the buyer taps the offer again.
  let creditOfferedTracked = false;
  let lastDisagreements = 0;
  let factLinkSeen = false;
  let factLinkObserver = null;
  // What the free summary was showing when the visitor last looked at it, so a
  // click on the $49 offer can be read next to the fact count it followed.
  let lastFact = null;

  const setBuyStatus = (message, kind) => {
    if (!buyStatus) return;
    buyStatus.textContent = message || '';
    buyStatus.className = 'cd-status' + (kind ? ' is-' + kind : '');
  };

  const setBuyButton = (text, {href = '', disabled = false} = {}) => {
    if (!buy) return;
    buy.hidden = false;
    buy.disabled = disabled;
    buy.textContent = text;
    if (href) buy.dataset.href = href;
    else delete buy.dataset.href;
  };

  // The scan this browser last completed, kept across reloads and sign-ins. A
  // paid credit is applied to it on the next visit, even when the scan itself
  // was run signed out, so a payment can never end up with no report behind it.
  const SCAN_MEMORY = 'contentDecayLastScan';
  const SCAN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function rememberScan(scan) {
    if (!scan || !SCAN_ID.test(String(scan.id || ''))) return;
    try {
      localStorage.setItem(SCAN_MEMORY, JSON.stringify({
        id: scan.id,
        hostname: scan.hostname || '',
        at: new Date().toISOString()
      }));
    } catch {
      // Private mode or a full store: the credit is still shown, it just cannot
      // be aimed at this scan automatically.
    }
  }

  function lastScan() {
    try {
      const stored = JSON.parse(localStorage.getItem(SCAN_MEMORY) || 'null');
      if (stored && SCAN_ID.test(String(stored.id || ''))) return stored;
    } catch { /* unreadable store: no remembered scan */ }
    return null;
  }

  function showOffer(scan) {
    if (!offer || !scan || !scan.id) return;
    currentScanId = scan.id;
    pendingConfirm = null;
    offer.hidden = false;
    if (offerHost) offerHost.textContent = scan.hostname || 'this site';
    setBuyButton('Buy the report · $49');
    setBuyStatus('');
    rememberScan(scan);
    applyCreditToScan(scan.id);
  }

  function purchaseUrl(scanId) {
    return '/content-decay/?purchased=1&scan=' + encodeURIComponent(scanId);
  }

  async function beginCheckout(scanId) {
    if (!buy || checkoutBusy) return;
    if (!window.ContentDecaySession) {
      setBuyStatus('Sign-in could not load. Refresh the page and try again.', 'error');
      return;
    }
    checkoutBusy = true;
    pendingConfirm = null;
    setBuyButton('Preparing checkout…', {disabled: true});
    setBuyStatus('');
    try {
      const active = await ContentDecaySession.session();
      if (!active) {
        checkoutBusy = false;
        showGuestBuy(scanId);
        return;
      }
      const result = await ContentDecaySession.api('checkout', {
        method: 'POST',
        token: active.access_token,
        body: {scan: scanId}
      });
      if (result.alreadyPurchased) {
        location.assign('/content-decay/report/?scan=' + encodeURIComponent(result.scanId || scanId));
        return;
      }
      // The server spent a paid credit or found an unpaid checkout instead of
      // opening a second payment for this report.
      if (result.pending && result.checkoutUrl) {
        track('content_decay_checkout_open', factParams());
        location.assign(result.checkoutUrl);
        return;
      }
      if (result.pending) {
        checkoutBusy = false;
        setBuyButton('Buy the report · $49');
        setBuyStatus('A payment for this report is already open. Reload this page in a moment to continue it.');
        return;
      }
      if (!result.url) throw new Error('Checkout did not return a payment link. No payment was taken.');
      track('content_decay_checkout_open', factParams());
      location.assign(result.url);
    } catch (error) {
      checkoutBusy = false;
      if (error.status === 401) {
        showGuestBuy(scanId);
        return;
      }
      track('content_decay_checkout_failed', {...factParams(), mode: 'scan'});
      setBuyButton('Try checkout again · $49');
      setBuyStatus(error.message || 'Checkout could not open. No payment was taken.', 'error');
    }
  }

  async function finishPurchase(scanId, sessionId) {
    if (!offer) return;
    if (!window.ContentDecaySession) {
      setBuyStatus('Sign-in could not load. Refresh the page and try again.', 'error');
      return;
    }
    offer.hidden = false;
    pendingConfirm = {scanId, sessionId};
    const signInHref = ContentDecaySession.signInUrl(
      purchaseUrl(scanId) + '&session_id=' + encodeURIComponent(sessionId)
    );
    setBuyButton('Confirming…', {disabled: true});
    setBuyStatus('Confirming your payment with Stripe…', 'busy');
    try {
      const active = await ContentDecaySession.session();
      if (!active) {
        setBuyButton('Sign in to finish', {href: signInHref});
        setBuyStatus('Payment received. Sign in to confirm it and open your report.', 'error');
        return;
      }
      const result = await ContentDecaySession.api('confirm', {
        method: 'POST',
        token: active.access_token,
        body: {sessionId}
      });
      if (result.paid === false) {
        pendingConfirm = null;
        setBuyButton('Buy the report · $49');
        setBuyStatus(result.refunded
          ? 'This purchase was refunded, so the report is no longer available. You can buy it again if you want access.'
          : 'This purchase is no longer active, so the report is not available.', 'error');
        return;
      }
      setBuyStatus('Payment confirmed. Opening your report…');
      location.replace('/content-decay/report/?scan=' + encodeURIComponent(scanId));
    } catch (error) {
      if (error.status === 401) {
        setBuyButton('Sign in to finish', {href: signInHref});
        setBuyStatus('Your session has ended. Sign in again to confirm the payment.', 'error');
        return;
      }
      setBuyButton('Try confirmation again');
      setBuyStatus((error.message || 'The payment could not be confirmed yet.')
        + ' If you were charged, reload this page in a moment: Stripe may still be sending us the payment.', 'error');
    }
  }

  // Spends a paid credit on one scan and opens the report. Returns true only
  // when the report actually opened, so a caller can fall back to showing the
  // credit instead of assuming it was applied.
  async function applyCreditToScan(scanId) {
    if (!scanId || !window.ContentDecaySession) return false;
    let active;
    try { active = await ContentDecaySession.session(); } catch { return false; }
    if (!active) return false;
    let result;
    try {
      result = await ContentDecaySession.api('claim', {
        method: 'POST',
        token: active.access_token,
        body: {scan: scanId}
      });
    } catch {
      // No credit, or a claim that failed for a reason the free summary should
      // not be blocked by. The offer below still works exactly as before.
      return false;
    }
    if (!result || !result.claimed) return false;
    track('content_decay_credit_claimed', factParams());
    setBuyButton('Opening your report…', {disabled: true});
    setBuyStatus('Your credit is applied. Opening the report…');
    location.assign('/content-decay/report/?scan=' + encodeURIComponent(scanId));
    return true;
  }

  function creditMessage(remembered) {
    return 'Your $49 report is already paid for'
      + (remembered && remembered.hostname ? ' and is waiting for your ' + remembered.hostname + ' scan' : '')
      + '. Scan the site and the report opens automatically. There is nothing more to pay.';
  }

  // Shows the credit that is already paid for, so the page never invites a
  // second payment for the same report.
  function showCredit(credit) {
    creditReady = credit || {available: true};
    if (!creditOfferedTracked) {
      creditOfferedTracked = true;
      track('content_decay_credit_offered', factParams());
    }
    const remembered = lastScan();
    setBuyButton('Credit ready · scan your site');
    setBuyStatus(creditMessage(remembered), 'busy');
    // The scan the credit is meant for is one click away instead of retyping the
    // address, which is also what keeps it off a different site by accident.
    if (remembered && remembered.hostname && input && !input.value.trim()) {
      input.value = remembered.hostname;
    }
  }

  // Asked on load and on the return from sign-in, so a buyer who paid before
  // scanning gets the report they paid for without doing anything else. Returns
  // true when the credit was spent or is shown waiting.
  async function loadExistingCredit() {
    if (!window.ContentDecaySession || !buy) return false;
    let active;
    try { active = await ContentDecaySession.session(); } catch { return false; }
    if (!active) return false;
    try {
      const result = await ContentDecaySession.api('credit', {
        method: 'POST',
        token: active.access_token,
        body: {}
      });
      if (result && result.available) {
        // Paid already: spend it on the scan this browser last completed, even
        // when that scan was run while signed out. That is what stops a paid
        // buyer from being offered the report again with no report behind it.
        const known = lastScan();
        const scan = currentScanId || (known && known.id) || null;
        if (scan && await applyCreditToScan(scan)) return true;
        showCredit(result);
        return true;
      }
      // A checkout this buyer already started. Offering to continue it is what
      // stops the page from selling the same report a second time.
      if (result && result.pending && result.checkoutUrl) {
        showPendingCheckout(result);
        return true;
      }
      return false;
    } catch {
      // Signed out, or the lookup failed. The normal offer still stands.
      return false;
    }
  }

  // Returning from sign-in with no scan in the URL. A paid credit is applied to
  // the last scan this browser ran; only a buyer with nothing paid reaches
  // checkout.
  async function startCreditPurchase() {
    if (await loadExistingCredit()) return;
    beginCreditCheckout();
  }

  // Points the buy button at the unpaid checkout instead of a new payment.
  function showPendingCheckout(state) {
    if (!state || !state.checkoutUrl) return;
    checkoutBusy = false;
    const seconds = Number(state.checkoutExpiresInSeconds);
    // Measured from now, not from the server's clock, so an unsynced device
    // cannot offer a session that has already expired.
    pendingUntil = Number.isFinite(seconds) && seconds > 0 ? Date.now() + seconds * 1000 : Date.now();
    setBuyButton('Continue checkout · $49', {href: state.checkoutUrl});
    setBuyStatus('You started this payment earlier. Continue where you left off.');
  }

  // Buys the $49 report before any scan exists. The payment becomes a credit on
  // the account and is spent on the first site the buyer scans.
  async function beginCreditCheckout() {
    if (!buy || checkoutBusy) return;
    if (!window.ContentDecaySession) {
      setBuyStatus('Sign-in could not load. Refresh the page and try again.', 'error');
      return;
    }
    checkoutBusy = true;
    setBuyButton('Preparing checkout…', {disabled: true});
    setBuyStatus('');
    try {
      const active = await ContentDecaySession.session();
      if (!active) {
        checkoutBusy = false;
        showGuestBuy(null);
        return;
      }
      const result = await ContentDecaySession.api('checkout', {
        method: 'POST',
        token: active.access_token,
        body: {credit: true, scan: currentScanId || undefined}
      });
      // The server refuses a second session when a credit is already open, and
      // the database allows only one unpaid-or-unspent credit per buyer.
      if (result.alreadyCredited) {
        checkoutBusy = false;
        if (result.checkoutUrl) {
          // An unpaid checkout already exists for this report. Finishing that
          // one is what keeps it to a single payment.
          track('content_decay_checkout_open', factParams());
          location.assign(result.checkoutUrl);
          return;
        }
        if (result.pending) {
          setBuyButton('Buy the report · $49');
          setBuyStatus('A payment for this report is already open. Reload this page in a moment to continue it.');
          return;
        }
        showCredit(result);
        if (typeof form.scrollIntoView === 'function') {
          form.scrollIntoView({behavior: 'smooth', block: 'center'});
        }
        return;
      }
      if (!result.url) throw new Error('Checkout did not return a payment link. No payment was taken.');
      track('content_decay_checkout_open', factParams());
      location.assign(result.url);
    } catch (error) {
      checkoutBusy = false;
      if (error.status === 401) {
        showGuestBuy(null);
        return;
      }
      track('content_decay_checkout_failed', {...factParams(), mode: 'credit'});
      setBuyButton('Try checkout again · $49');
      setBuyStatus(error.message || 'Checkout could not open. No payment was taken.', 'error');
    }
  }

  // Returning from a credit purchase. Confirming here means a delayed webhook
  // cannot leave a paying buyer without their credit.
  async function confirmCreditPurchase(sessionId) {
    if (!buy) return;
    if (!window.ContentDecaySession) {
      setBuyStatus('Sign-in could not load. Refresh the page and try again.', 'error');
      return;
    }
    const signIn = () => ContentDecaySession.signInUrl(
      '/content-decay/?credit=1'
      + (currentScanId ? '&scan=' + encodeURIComponent(currentScanId) : '')
      + '&session_id=' + encodeURIComponent(sessionId)
    );
    setBuyButton('Confirming…', {disabled: true});
    setBuyStatus('Confirming your payment with Stripe…', 'busy');
    try {
      const active = await ContentDecaySession.session();
      if (!active) {
        await sendGuestSignInLink(sessionId);
        setBuyButton('Buy the report · $49');
        setBuyStatus('Payment received. Check your email for a link to set your password. After you sign in, scan your site and the credit opens the report.');
        setStatus('Payment received. Check your email to set your password.');
        return;
      }
      const result = await ContentDecaySession.api('confirm', {
        method: 'POST',
        token: active.access_token,
        body: {sessionId, credit: true}
      });
      if (result.paid === false) {
        setBuyButton('Buy the report · $49');
        setBuyStatus(result.refunded
          ? 'This purchase was refunded, so there is no credit to use.'
          : 'This purchase is no longer active, so there is no credit to use.', 'error');
        return;
      }
      checkoutBusy = false;
      track('content_decay_credit_confirmed', factParams());
      // The payment is a credit now. If this browser already ran the scan the
      // buyer wants, spend it here instead of asking them to scan again.
      const paidFor = currentScanId || (lastScan() && lastScan().id) || null;
      if (paidFor && await applyCreditToScan(paidFor)) return;
      setBuyButton('Buy the report · $49');
      setBuyStatus('Payment received. Scan your site in step 1 and the report will open automatically.');
      setStatus('Payment received. Scan your site in step 1 and the report will open automatically.');
    } catch (error) {
      if (error.status === 401) {
        setBuyButton('Sign in to finish', {href: signIn()});
        setBuyStatus('Your session has ended. Sign in again to finish setting up your credit.', 'error');
        return;
      }
      setBuyButton('Try confirmation again');
      setBuyStatus((error.message || 'The payment could not be confirmed yet.')
        + ' If you were charged, reload this page in a moment: Stripe may still be sending us the payment.', 'error');
    }
  }

  const factsLink = document.getElementById('cd-facts-link');
  if (factsLink) {
    factsLink.addEventListener('click', () => {
      track('content_decay_fact_link_click', {disagreements: lastDisagreements});
    });
  }

  if (buy) {
    buy.addEventListener('click', () => {
      if (!window.ContentDecaySession) {
        setBuyStatus('Sign-in could not load. Refresh the page and try again.', 'error');
        return;
      }
      if (buy.dataset.href) {
        // The Stripe session behind a continue link can lapse while this tab is
        // open. Starting a fresh checkout is better than a dead checkout page.
        const lapsed = Boolean(pendingUntil) && Date.now() >= pendingUntil;
        track('content_decay_continue_click', {...factParams(), lapsed: lapsed ? 1 : 0});
        if (lapsed) {
          delete buy.dataset.href;
          pendingUntil = 0;
          beginCreditCheckout();
          return;
        }
        location.assign(buy.dataset.href);
        return;
      }
      if (pendingConfirm) {
        finishPurchase(pendingConfirm.scanId, pendingConfirm.sessionId);
        return;
      }
      if (currentScanId) {
        track('content_decay_offer_click', factParams());
        beginCheckout(currentScanId);
        return;
      }
      // Already paid for a report they have not used: point at the scan
      // instead of opening another payment.
      if (creditReady) {
        track('content_decay_offer_click', factParams());
        showCredit(creditReady);
        try { input.focus({preventScroll: true}); } catch { /* older browsers */ }
        if (typeof form.scrollIntoView === 'function') {
          form.scrollIntoView({behavior: 'smooth', block: 'center'});
        }
        return;
      }
      // No scan yet: sell the credit now. It is spent automatically on the
      // first site this buyer scans.
      track('content_decay_offer_click', factParams());
      beginCreditCheckout();
    });
  }

  const setStatus = (message, kind) => {
    status.textContent = message || '';
    status.className = 'cd-status' + (kind ? ' is-' + kind : '');
  };

  const label = (value) => String(value ?? 0);

  // ---- Funnel analytics ---------------------------------------------------
  // Counts only, and only when the visitor allowed analytics and the Google tag
  // is present. No scan id, hostname, page URL or email is ever sent, so these
  // events can sit in the public property without exposing anyone's site.
  // The free summary state an offer click came from. Counts only: no scan id,
  // hostname or page URL, and nothing is added to the free API response.
  function factParams() {
    return {
      fact_check: lastFact ? 1 : 0,
      facts_compared: lastFact ? lastFact.facts : 0,
      disagreements: lastFact ? lastFact.disagreements : 0
    };
  }

  function track(name, params) {
    try {
      if (!window.AEOGEOCookieConsent?.allowsAnalytics?.()) return;
      if (typeof window.gtag !== 'function') return;
      window.gtag('event', name, params || {});
    } catch { /* analytics must never break the page */ }
  }

  // "Reached the fact-check link" means the link itself scrolled into view, not
  // that the page loaded. Fires once per scan so a visitor who scrolls up and
  // down does not inflate the number.
  //
  // Only one observer may ever watch the link. A second scan on the same visit
  // would otherwise leave the first scan's observer attached, and both could
  // report the same view.
  function stopFactLinkWatch() {
    if (!factLinkObserver) return;
    try {
      factLinkObserver.disconnect();
    } catch { /* an already-finished observer is fine */ }
    factLinkObserver = null;
  }

  function watchFactLink(link, disagreements) {
    stopFactLinkWatch();
    factLinkSeen = false;
    if (typeof window.IntersectionObserver !== 'function') return;
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting || factLinkSeen) continue;
        factLinkSeen = true;
        track('content_decay_fact_link_view', {disagreements});
        observer.disconnect();
        factLinkObserver = null;
      }
    }, {threshold: 0.5});
    factLinkObserver = observer;
    observer.observe(link);
  }

  // The free summary gets the count of facts compared and disagreements found,
  // so a visitor can see there is something specific to unlock. The conflicts
  // themselves are only in the paid report; the API never sends them here.
  function renderFacts(scan) {
    const block = document.getElementById('cd-facts');
    const line = document.getElementById('cd-facts-line');
    const link = document.getElementById('cd-facts-link');
    if (!block || !line || !link) return;
    const check = scan.factCheck || null;
    const facts = Number(check?.factsCompared);
    const disagreements = Number(check?.disagreements) || 0;
    if (!check || !Number.isFinite(facts) || facts <= 0) {
      stopFactLinkWatch();
      lastFact = null;
      block.hidden = true;
      return;
    }
    const pages = Number(scan.pagesScanned) || 0;
    const pageLabel = pages
      ? ' across the ' + pages + ' page' + (pages === 1 ? '' : 's') + ' we read'
      : '';
    line.textContent = disagreements > 0
      ? 'We compared ' + facts + ' facts about your business' + pageLabel + ' and found '
        + disagreements + ' place' + (disagreements === 1 ? '' : 's')
        + ' where your own pages disagree with each other.'
      : 'We compared ' + facts + ' facts about your business' + pageLabel
        + ' and found no contradictions between pages.';
    link.hidden = disagreements <= 0;
    block.hidden = false;
    lastDisagreements = disagreements;
    lastFact = {facts, disagreements, pages};
    if (disagreements > 0) watchFactLink(link, disagreements);
    else stopFactLinkWatch();
  }

  function render(scan) {
    const summary = scan.summary || {};
    results.hidden = false;

    const discovered = Number(summary.pagesDiscovered);
    const skipped = Number(summary.pagesSkipped) || 0;
    const unread = Number(summary.pagesUnread) || 0;
    const partial = summary.coverageComplete === false;
    const knownCoverage = Number.isFinite(discovered);
    const lowerBound = summary.pagesDiscoveredLowerBound === true;
    const discoveredLabel = (lowerBound ? 'at least ' : '') + label(discovered);

    scope.textContent = knownCoverage && discovered > scan.pagesScanned
      ? 'Read ' + label(scan.pagesScanned) + ' of ' + discoveredLabel + ' discovered pages on ' + scan.hostname + '.'
      : 'Scanned ' + label(scan.pagesScanned) + ' page'
        + (scan.pagesScanned === 1 ? '' : 's') + ' on ' + scan.hostname + '.';
    scope.className = 'cd-scope' + (partial ? ' is-partial' : '');

    const rows = knownCoverage ? [
      ['Pages discovered', discoveredLabel, ''],
      ['Pages read', label(scan.pagesScanned), ''],
      ['Pages skipped', label(skipped), skipped ? 'cd-warn' : 'cd-good'],
      ['Pages not reached', label(unread), unread ? 'cd-warn' : 'cd-good'],
      ['Average words per page', label(summary.averageWords), '']
    ] : [
      ['Pages read', label(scan.pagesScanned), ''],
      ['Average words per page', label(summary.averageWords), '']
    ];

    rows.push(
      ['Pages under 300 words', label(summary.thinPages), summary.thinPages ? 'cd-warn' : 'cd-good'],
      ['Pages without one clear H1', label(summary.pagesWithoutSingleH1), summary.pagesWithoutSingleH1 ? 'cd-warn' : 'cd-good'],
      ['Pages declaring an update date', label(summary.pagesWithDeclaredDate), ''],
      ['Pages declaring no date', label(summary.undatedPages), summary.undatedPages ? 'cd-warn' : 'cd-good'],
      ['Declared stale over 12 months', label(summary.staleOver12Months), summary.staleOver12Months ? 'cd-warn' : 'cd-good'],
      ['Pages with structured data', label(summary.pagesWithJsonLd), ''],
      ['Pages with a named author', label(summary.pagesWithAuthor), ''],
      ['Pages with an FAQ section', label(summary.pagesWithFaq), '']
    );

    metrics.textContent = '';
    for (const [term, value, tone] of rows) {
      const wrapper = document.createElement('div');
      wrapper.className = 'cd-metric';
      const dt = document.createElement('dt');
      dt.textContent = term;
      const dd = document.createElement('dd');
      dd.textContent = value;
      if (tone) dd.className = tone;
      wrapper.append(dt, dd);
      metrics.append(wrapper);
    }

    const parts = [];
    if (partial) {
      const reasons = [];
      if (skipped) reasons.push(skipped + ' skipped');
      if (unread) reasons.push(unread + ' not reached');
      parts.push('Partial scan' + (reasons.length ? ' (' + reasons.join(', ') + ')' : '')
        + ': this summary describes only the pages that were read.');
    }
    if (summary.oldestContentDate) {
      parts.push('Oldest declared update: ' + new Date(summary.oldestContentDate).toLocaleDateString() + '.');
    }
    if (summary.newestContentDate) {
      parts.push('Newest declared update: ' + new Date(summary.newestContentDate).toLocaleDateString() + '.');
    }
    parts.push('An undated page is not automatically stale, and an old page with current information is not decayed. These are crawl facts, not a verdict.');
    note.textContent = parts.join(' ');

    renderFacts(scan);

    track('content_decay_scan_complete', {
      pages_scanned: Number(scan.pagesScanned) || 0,
      fact_check: scan.factCheck ? 1 : 0,
      disagreements: Number(scan.factCheck?.disagreements) || 0
    });
  }

  async function poll(token) {
    const started = Date.now();
    while (Date.now() - started < MAX_WAIT_MS) {
      await new Promise(resolve => setTimeout(resolve, POLL_MS));
      let response;
      try {
        response = await fetch(ENDPOINT + '?token=' + encodeURIComponent(token), {
          headers: {Accept: 'application/json'}
        });
      } catch {
        continue;
      }
      if (!response.ok) {
        if (response.status === 404) throw new Error('That scan reference no longer exists.');
        continue;
      }
      const scan = await response.json();
      if (scan.status === 'completed') return scan;
      if (scan.status === 'failed') throw new Error(scan.error || 'The scan could not finish.');
      setStatus('Reading pages… ' + (scan.pagesScanned ? scan.pagesScanned + ' read so far.' : 'starting.'), 'busy');
    }
    throw new Error('The scan is taking longer than expected. Try again with a smaller site.');
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const url = input.value.trim();
    if (!url) {
      setStatus('Enter a website address first.', 'error');
      input.focus();
      return;
    }

    submit.disabled = true;
    results.hidden = true;
    setStatus('Starting the scan…', 'busy');

    try {
      const response = await fetch(ENDPOINT, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({url})
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload.error || 'The scan could not start.');
      }
      if (!payload.token) throw new Error('The scan started without a reference.');
      setStatus('Scanning up to ' + (payload.pageLimit || 10) + ' pages…', 'busy');
      const scan = await poll(payload.token);
      render(scan);
      showOffer(scan);
      setStatus('Scan complete.');
    } catch (error) {
      setStatus(error.message || 'The scan could not finish.', 'error');
    } finally {
      submit.disabled = false;
    }
  });

  // A buyer who is not signed in pays first. One email makes the account on the
  // server; the set-password email is sent after Stripe says the payment is paid.
  function showGuestBuy(scanId) {
    const host = document.getElementById('cd-guest');
    if (host) host.hidden = false;
    setBuyButton('Buy the report · $49');
    setBuyStatus('Enter your email to pay. No account is needed first.');
    document.getElementById('cd-guest-email')?.focus();
  }

  async function sendGuestSignInLink(sessionId) {
    if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId || '')) return;
    try {
      await fetch('/.netlify/functions/guest-signin-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId })
      });
    } catch { /* Forgot password on the login page still works */ }
  }

  const guestPay = document.getElementById('cd-guest-pay');
  if (guestPay) {
    guestPay.addEventListener('click', async () => {
      if (checkoutBusy || !window.ContentDecaySession) return;
      const email = (document.getElementById('cd-guest-email')?.value || '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        setBuyStatus('Enter a valid email address for your receipt.', 'error');
        return;
      }
      checkoutBusy = true;
      guestPay.disabled = true;
      setBuyStatus('Opening secure checkout…', 'busy');
      try {
        const result = await ContentDecaySession.api('checkout', { method: 'POST', body: { credit: true, email, scan: currentScanId || undefined } });
        if (result.alreadyCredited && result.checkoutUrl) {
          location.assign(result.checkoutUrl);
          return;
        }
        if (!result.url) throw new Error('Checkout did not return a payment link. No payment was taken.');
        track('content_decay_checkout_open', factParams());
        location.assign(result.url);
      } catch (error) {
        guestPay.disabled = false;
        setBuyStatus(error.message || 'Checkout could not open. No payment was taken.', 'error');
      } finally {
        checkoutBusy = false;
      }
    });
  }

  // Returning from Stripe or from sign-in. The scan id is the only state the
  // return URL carries; identity and entitlement are checked by the server.
  const params = new URLSearchParams(location.search);
  const linkedScan = params.get('scan');
  // A scan named in the URL stays the scan this page is working on: a credit
  // bought for it is applied after sign-in instead of being asked for again.
  if (linkedScan && SCAN_ID.test(linkedScan)) currentScanId = linkedScan;
  if (params.get('checkout') === 'cancelled') {
    setStatus('Checkout was cancelled. No payment was taken.', 'error');
  }
  const returnedSession = params.get('session_id');
  if (params.get('purchased') === '1' && linkedScan && returnedSession) {
    currentScanId = linkedScan;
    finishPurchase(linkedScan, returnedSession);
  } else if (params.get('credit') === '1' && returnedSession) {
    if (offer) offer.hidden = false;
    confirmCreditPurchase(returnedSession);
  } else if (params.get('buy') === '1' && linkedScan) {
    currentScanId = linkedScan;
    if (offer) offer.hidden = false;
    beginCheckout(linkedScan);
  } else if (params.get('buy') === '1') {
    if (offer) offer.hidden = false;
    startCreditPurchase();
  }

  // The diagnostic hub submits this page as ?url=..., so the visitor's domain
  // must not be dropped at the door: prefill the form and run the same scan the
  // page's own button runs. The parameter is then stripped so a reload cannot
  // start a second scan, and purchase returns above win because those URLs
  // carry their own state.
  const sharedUrl = (params.get('url') || '').trim();
  if (sharedUrl && !linkedScan && !returnedSession && params.get('buy') !== '1') {
    input.value = sharedUrl;
    const cleanUrl = new URL(location.href);
    cleanUrl.searchParams.delete('url');
    history.replaceState(null, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
    if (typeof form.requestSubmit === 'function') form.requestSubmit();
    else form.dispatchEvent(new Event('submit', {cancelable: true}));
  }

  // A returning buyer may already hold an unspent credit. Showing it here is
  // what stops the page from selling the same report twice. The buy=1 branch
  // above already asked, so it is not asked twice.
  if (!returnedSession && params.get('buy') !== '1') loadExistingCredit();
})();

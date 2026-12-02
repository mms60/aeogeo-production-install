/* Keeps the first piece of content clear of the 72px fixed header on the pages
   that space their hero instead of padding the body.

   It is deliberately a measurement, not a fixed padding: the guard removes any
   offset it applied earlier, reads the real gap between the header and the
   first content, and adds only the shortfall. Pages that already clear the
   header (39px to 123px today) therefore keep exactly the spacing they have,
   while a hero whose padding shrinks later cannot slide under the header. */
(function () {
  'use strict';

  var MIN_GAP = 8; // breathing room between the header and the first line of content

  function findHeader() {
    return document.querySelector('header.site-nav.website-header') || document.querySelector('header');
  }

  function findMain() {
    return document.querySelector('main');
  }

  // Re-resolved on every run: a script that swaps <main> would otherwise leave
  // the guard measuring a detached node and quietly doing nothing.
  var header = findHeader();
  var main = findMain();
  if (!header || !main) return;

  var applied = 0;
  var frame = 0;

  function clearGuard() {
    if (main) main.style.paddingTop = '';
    applied = 0;
  }

  function firstContent() {
    if (!main) return null;
    var heading = main.querySelector('h1');
    if (heading && heading.getBoundingClientRect().height > 0) return heading;
    var nodes = main.querySelectorAll('h1, h2, p, section, div, a, img');
    for (var i = 0; i < nodes.length; i += 1) {
      var box = nodes[i].getBoundingClientRect();
      if (box.height > 0 && box.width > 0 && getComputedStyle(nodes[i]).visibility !== 'hidden') return nodes[i];
    }
    return null;
  }

  function sync() {
    frame = 0;

    header = findHeader();
    main = findMain();
    var target = main && firstContent();
    if (!header || !main || !target) {
      clearGuard();
      document.documentElement.setAttribute('data-header-guard', 'clear');
      return;
    }

    // Measure in document space. getBoundingClientRect() is viewport-relative
    // and the header is fixed, so on a scrolled page (following a #anchor link,
    // for example) the first content looked thousands of pixels below the
    // header and the guard padded <main> by that amount, which pushed the
    // anchor target far out of view. Subtracting what we already applied keeps
    // the measurement on the unguarded layout.
    var scrollY = window.pageYOffset || document.documentElement.scrollTop || 0;
    var padding = parseFloat(getComputedStyle(main).paddingTop) || 0;
    var base = Math.max(0, padding - applied);
    var shortfall = Math.ceil(
      header.getBoundingClientRect().bottom + MIN_GAP - (target.getBoundingClientRect().top + scrollY - applied)
    );

    if (shortfall > 0) {
      // Only write when the value changes, so the guard's own style edit does
      // not bounce back through the MutationObserver forever.
      if (base + shortfall !== padding) main.style.paddingTop = base + shortfall + 'px';
      applied = shortfall;
    } else if (applied) {
      main.style.paddingTop = base ? base + 'px' : '';
      applied = 0;
    }
    document.documentElement.setAttribute('data-header-guard', applied ? 'applied:' + applied : 'clear');
  }

  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(sync);
  }

  // A hero can lose spacing without the main column changing size (collapsed
  // margins, a class swap, an injected rule), and then no resize fires. Style
  // and class changes are therefore debounced instead of rAF-throttled, so a
  // scroll-driven class toggle does not force a layout on every frame.
  var debounce = 0;
  function scheduleSoon() {
    if (debounce) return;
    debounce = setTimeout(function () {
      debounce = 0;
      sync();
    }, 120);
  }

  schedule();
  window.addEventListener('load', schedule);
  window.addEventListener('pageshow', schedule);
  window.addEventListener('resize', schedule, { passive: true });
  window.addEventListener('orientationchange', schedule);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(schedule).catch(function () {});
  if (typeof ResizeObserver !== 'undefined') {
    // The header, the main column and the first content block all change size
    // when hero spacing is edited, so watching all three catches a collapsed
    // hero as well as a resized window.
    var observer = new ResizeObserver(schedule);
    observer.observe(main);
    observer.observe(header);
    observer.observe(document.body);
    var target = main && firstContent();
    if (target) observer.observe(target);
  }
  if (typeof MutationObserver !== 'undefined') {
    var mutations = new MutationObserver(scheduleSoon);
    mutations.observe(document.head || document.documentElement, { childList: true, subtree: true });
    mutations.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style'],
    });
  }
})();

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
  var header = document.querySelector('header.site-nav.website-header') || document.querySelector('header');
  var main = document.querySelector('main');
  if (!header || !main) return;

  var applied = 0;
  var frame = 0;

  function clearGuard() {
    if (!applied) return;
    main.style.paddingTop = '';
    applied = 0;
  }

  function firstContent() {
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
    clearGuard();

    var target = firstContent();
    if (!target) return;

    var shortfall = Math.ceil(header.getBoundingClientRect().bottom + MIN_GAP - target.getBoundingClientRect().top);
    if (shortfall > 0) {
      var base = parseFloat(getComputedStyle(main).paddingTop) || 0;
      main.style.paddingTop = base + shortfall + 'px';
      applied = shortfall;
    }
    document.documentElement.setAttribute('data-header-guard', applied ? 'applied:' + applied : 'clear');
  }

  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(sync);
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
    var target = firstContent();
    if (target) observer.observe(target);
  }
})();

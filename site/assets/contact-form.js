// Contact form -> Supabase Edge Function (send-email).
//
// The form keeps its Netlify attributes as a safety net: if the email function is
// not deployed or is not configured, this script hands the form back to Netlify
// so a visitor's message is never lost. The visitor always gets a visible
// success or error message, and a sent message cannot be sent twice.
(function () {
  'use strict';
  var ENDPOINT = 'https://ftwohoenimegsmtliqgz.supabase.co/functions/v1/send-email';
  var form = document.getElementById('contact-form');
  if (!form || !window.fetch) return;
  var status = document.getElementById('contact-status');
  var button = form.querySelector('button[type="submit"]');
  var buttonHtml = button ? button.innerHTML : '';
  var started = Date.now();
  var sent = false;

  function field(name) {
    var input = form.querySelector('[name="' + name + '"]');
    return input ? String(input.value || '').trim() : '';
  }

  function say(message, isError) {
    if (!status) return;
    status.textContent = message;
    status.hidden = false;
    status.setAttribute('role', isError ? 'alert' : 'status');
    status.style.borderColor = isError ? 'rgba(255,140,140,.6)' : 'rgba(110,168,255,.55)';
    try { status.focus({preventScroll: true}); } catch (error) { /* focus is optional */ }
  }

  function busy(state) {
    if (!button) return;
    button.disabled = state;
    if (state) button.textContent = 'Sending...';
    else button.innerHTML = buttonHtml;
  }

  function fallBackToNetlify() {
    say('Sending your message through the website form instead...', false);
    if (typeof form.submit === 'function') form.submit();
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    if (sent || (button && button.disabled)) return;
    if (typeof form.reportValidity === 'function' && !form.reportValidity()) return;

    var payload = {
      kind: 'contact',
      name: (field('firstName') + ' ' + field('lastName')).trim(),
      email: field('email'),
      phone: field('phone'),
      subject: field('subject'),
      message: field('message'),
      company: field('bot-field'),
      elapsed: Date.now() - started
    };

    busy(true);
    say('Sending your message...', false);

    window.fetch(ENDPOINT, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload)
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (body) {
        return {status: response.status, body: body || {}};
      });
    }).then(function (result) {
      if (result.status >= 200 && result.status < 300) {
        sent = true;
        form.reset();
        busy(false);
        if (button) button.disabled = true;
        say('Thank you. Your message is on its way. We review every message within one business day.', false);
        return;
      }
      var unavailable = result.status === 404
        || (result.status === 503 && result.body.code === 'email_configuration');
      if (unavailable) {
        busy(false);
        fallBackToNetlify();
        return;
      }
      busy(false);
      say(result.body.error || 'Your message could not be sent. Please try again, or call (469) 905-2836.', true);
    }).catch(function () {
      busy(false);
      fallBackToNetlify();
    });
  });
}());

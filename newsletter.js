// Puts the newsletter sign-up form in any <section data-newsletter>.
(function () {
  document.querySelectorAll('[data-newsletter]').forEach(function (section) {
    section.innerHTML =
      '<h2>Get our newsletter</h2>' +
      '<p>We\'ll email you when we release a new game or post a new article. Unsubscribe any time.</p>' +
      '<form class="newsletter-form">' +
        '<label for="newsletter-email">Email address</label>' +
        '<div class="newsletter-row">' +
          '<input id="newsletter-email" name="email" type="email" autocomplete="email" maxlength="254" required>' +
          '<button type="submit" class="newsletter-btn">Sign up</button>' +
        '</div>' +
        // Hidden from people; sign-ups from bots that fill it in are ignored.
        '<input class="newsletter-trap" name="website" type="text" tabindex="-1" autocomplete="off" aria-hidden="true">' +
      '</form>' +
      '<p class="newsletter-status" role="status"></p>' +
      '<p class="account-note">We only use your address for this. See our <a href="./privacy-policy.html">Privacy Policy</a>.</p>';

    var form = section.querySelector('form');
    var status = section.querySelector('.newsletter-status');
    var button = form.querySelector('button');

    function show(text, isError) {
      status.textContent = text;
      status.className = 'newsletter-status account-message' + (isError ? ' is-error' : '');
    }

    form.addEventListener('submit', function (event) {
      event.preventDefault();
      button.disabled = true;
      fetch('/api/newsletter/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: form.elements.email.value, website: form.elements.website.value })
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (!res.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
          form.hidden = true;
          show('Almost done! Check your inbox (and spam folder) for a link to confirm. If you were already signed up, you\'re all set.');
        });
      }).catch(function (err) {
        show(err instanceof TypeError ? 'We couldn\'t reach the server. Please try again.' : err.message, true);
      }).then(function () { button.disabled = false; });
    });
  });
})();

// The account page: log in with Google or Discord, link or unlink the other,
// log out. The session is an HttpOnly cookie set by /api/account (see
// netlify/functions/account-api.mjs), so this page only ever calls the API.
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var NAMES = { google: 'Google', discord: 'Discord' };

  var MESSAGES = {
    ok: 'You\'re logged in.',
    expired: 'That login took too long or was opened in another browser. Please try again.',
    cancelled: 'Login cancelled.',
    provider: 'We couldn\'t reach {p}. Please try again.',
    taken: 'That {p} account already has its own Steel Fish account. Log out and log in with {p} to use that one instead.',
    has_other: 'This account already has a different {p} account linked. Unlink it first.',
    login_first: 'Please log in first.'
  };

  function showMessage(text, isError) {
    var el = $('account-message');
    el.textContent = text;
    el.className = 'account-message' + (isError ? ' is-error' : '');
    el.hidden = !text;
  }

  // Turn ?auth=… from the login round trip into a message, then tidy the URL.
  function readResult() {
    var params = new URLSearchParams(location.search);
    var result = params.get('auth');
    if (!result) return;
    var p = NAMES[params.get('provider')] || 'that service';
    if (result === 'ok') showMessage(MESSAGES.ok);
    else if (result === 'linked') showMessage(p + ' is now linked. You can log in with either one.');
    else showMessage((MESSAGES[params.get('reason')] || 'Something went wrong. Please try again.').replace(/\{p\}/g, p), true);
    history.replaceState(null, '', location.pathname);
  }

  function api(method, path, body) {
    return fetch('/api/account/' + path, {
      method: method,
      credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) { var err = new Error(data.error || 'Something went wrong.'); err.status = res.status; throw err; }
        return data;
      });
    });
  }

  function render(account) {
    $('account-loading').hidden = true;
    $('account-logged-out').hidden = !!account;
    $('account-logged-in').hidden = !account;
    if (!account) return;

    $('account-name').textContent = account.display_name;
    var avatar = $('account-avatar');
    avatar.hidden = !account.avatar_url;
    if (account.avatar_url) avatar.src = account.avatar_url;

    var tier = account.supporter && account.supporter.tier;
    $('account-supporter').hidden = !tier;
    if (tier) $('account-supporter').textContent = 'Supporter: ' + account.supporter.name + '. Thank you!';

    var logins = account.logins || {};
    var count = (logins.google ? 1 : 0) + (logins.discord ? 1 : 0);
    document.querySelectorAll('.login-list li').forEach(function (li) {
      var provider = li.getAttribute('data-provider');
      var info = logins[provider];
      li.querySelector('.login-detail').textContent = info
        ? (provider === 'google' ? (info.email || info.name) : '@' + info.username)
        : 'Not linked';
      li.querySelector('[data-action="link"]').hidden = !!info;
      var unlink = li.querySelector('[data-action="unlink"]');
      unlink.hidden = !info;
      unlink.disabled = count < 2;
      unlink.title = count < 2 ? 'Link another way to log in first.' : '';
    });
  }

  // ---- Newsletter ----
  // Accounts with a Google login use that address. Discord doesn't tell us
  // one, so those accounts type it in and confirm it by email.

  var newsletter = null;

  function renderNewsletter(state) {
    newsletter = state;
    $('newsletter-loading').hidden = true;
    $('newsletter-settings').hidden = false;
    $('newsletter-email-form').hidden = true;
    var box = $('newsletter-checkbox');
    box.disabled = false;
    box.checked = state.subscribed || !!state.pending_email;
    $('newsletter-note').textContent = state.subscribed ? 'Sent to ' + state.email + '.'
      : state.pending_email ? 'Almost done! Open the link we sent to ' + state.pending_email + ' to confirm. To use another address, untick the box and tick it again.'
      : state.login_email ? 'We\'ll send it to ' + state.login_email + '.'
      : '';
  }

  function loadNewsletter() {
    api('GET', 'newsletter').then(renderNewsletter).catch(function () {
      $('newsletter-loading').textContent = 'We couldn\'t load your newsletter setting. Please reload the page.';
    });
  }

  function saveNewsletter(body) {
    var box = $('newsletter-checkbox');
    var send = $('newsletter-email-form').querySelector('button');
    box.disabled = send.disabled = true;
    api('POST', 'newsletter', body).then(function (state) {
      showMessage('');
      renderNewsletter(state);
    }).catch(function (err) {
      showMessage(err.message, true);
      // Keep the email form open so they can fix a typo; otherwise undo the tick.
      if (!body.email) renderNewsletter(newsletter);
      box.disabled = false;
    }).then(function () { send.disabled = false; });
  }

  $('newsletter-checkbox').addEventListener('change', function () {
    var signedUp = newsletter.subscribed || newsletter.pending_email;
    if (!this.checked && !signedUp) {
      $('newsletter-email-form').hidden = true; // ticked it, then changed their mind
    } else if (this.checked && !newsletter.login_email) {
      $('newsletter-email-form').hidden = false;
      $('newsletter-email').focus();
    } else {
      saveNewsletter({ subscribed: this.checked });
    }
  });

  $('newsletter-email-form').addEventListener('submit', function (event) {
    event.preventDefault();
    saveNewsletter({ subscribed: true, email: $('newsletter-email').value });
  });

  function load() {
    api('GET', 'me').then(function (data) { render(data.account); loadNewsletter(); }).catch(function (err) {
      render(null);
      if (err.status !== 401) showMessage(err.message, true);
    });
  }

  document.querySelectorAll('.login-list [data-action="unlink"]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var provider = btn.closest('li').getAttribute('data-provider');
      if (!confirm('Unlink ' + NAMES[provider] + '? You won\'t be able to log in with it until you link it again.')) return;
      btn.disabled = true;
      api('POST', 'unlink', { provider: provider }).then(function (data) {
        showMessage(NAMES[provider] + ' is no longer linked.');
        render(data.account);
        loadNewsletter();
      }).catch(function (err) { showMessage(err.message, true); btn.disabled = false; });
    });
  });

  $('account-logout').addEventListener('click', function () {
    api('POST', 'logout').catch(function () {}).then(function () {
      showMessage('You\'re logged out.');
      render(null);
      var nav = $('nav-account');
      if (nav) nav.textContent = 'Log in';
    });
  });

  // ---- Your data ----

  function showDataStatus(text, isError) {
    var el = $('account-data-status');
    el.textContent = text;
    el.className = 'account-message' + (isError ? ' is-error' : '');
    el.hidden = !text;
  }

  $('account-download').addEventListener('click', function () {
    var btn = this;
    btn.disabled = true;
    showDataStatus('Collecting your data…');
    api('GET', 'export').then(function (data) {
      var url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      var a = document.createElement('a');
      a.href = url;
      a.download = 'steel-fish-studios-data.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
      showDataStatus('Your data was downloaded. It can include private letters, so keep the file safe.');
    }).catch(function (err) { showDataStatus(err.message, true); }).then(function () { btn.disabled = false; });
  });

  var deleteForm = $('account-delete-form');
  var deleteInput = $('account-delete-confirm');
  var deleteSubmit = deleteForm.querySelector('[type="submit"]');
  function deleteConfirmed() { return deleteInput.value.trim().toUpperCase() === 'DELETE'; }

  function toggleDelete(open) {
    deleteForm.hidden = !open;
    $('account-delete').setAttribute('aria-expanded', String(open));
    deleteInput.value = '';
    deleteSubmit.disabled = true;
    showDataStatus('');
    if (open) deleteInput.focus();
  }

  $('account-delete').addEventListener('click', function () { toggleDelete(deleteForm.hidden); });
  $('account-delete-cancel').addEventListener('click', function () { toggleDelete(false); });
  deleteInput.addEventListener('input', function () { deleteSubmit.disabled = !deleteConfirmed(); });

  deleteForm.addEventListener('submit', function (event) {
    event.preventDefault();
    if (!deleteConfirmed()) return;
    deleteSubmit.disabled = true;
    showDataStatus('Deleting your account…');
    api('POST', 'delete', { confirm: 'DELETE' }).then(function () {
      toggleDelete(false);
      render(null);
      showMessage('Your account and its data were deleted.');
      var nav = $('nav-account');
      if (nav) nav.textContent = 'Log in';
      window.scrollTo(0, 0);
    }).catch(function (err) {
      showDataStatus(err.message, true);
      deleteSubmit.disabled = false;
    });
  });

  readResult();
  load();
})();

document.querySelector('#login-form').addEventListener('submit', async event => {
  event.preventDefault();
  const message = document.querySelector('#login-message');
  const button = event.target.querySelector('button[type="submit"]');
  const payload = {
    username: document.querySelector('#login-username').value.trim(),
    password: document.querySelector('#login-password').value
  };

  button.disabled = true;
  button.classList.add('is-loading');
  message.textContent = '';
  message.className = 'form-message';

  try {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await response.json();
    if (!response.ok) {
      message.textContent = data.error || 'Sign in failed.';
      message.className = 'form-message error';
      const card = document.querySelector('.login-card'); card.classList.remove('shake'); void card.offsetWidth; card.classList.add('shake');
      window.sfx?.('error');
      return;
    }
    document.querySelector('.login-card').classList.add('leaving');
    await new Promise(r => setTimeout(r, 220));
    window.location.replace('/');
  } catch {
    message.textContent = 'Could not reach the server. Try again.';
    message.className = 'form-message error';
  } finally {
    button.disabled = false;
    button.classList.remove('is-loading');
  }
});

// Only offer "Create an account" while the admin has public registration switched on.
fetch('/api/public-config').then(r => r.ok ? r.json() : null).then(config => {
  if (config && config.registrationOpen) document.querySelector('#signup-line').hidden = false;
}).catch(() => { /* leave the link hidden */ });

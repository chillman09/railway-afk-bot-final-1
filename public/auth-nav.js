(async function initAuthNav() {
  try {
    const res = await fetch('/api/auth/me');
    if (!res.ok) { window.location.href = '/login'; return; }
    const { user } = await res.json();
    const chip = document.querySelector('#user-chip');
    if (chip) chip.textContent = user.username === user.role ? user.username : `${user.username} · ${user.role}`;
    const adminLink = document.querySelector('#admin-link');
    if (adminLink) adminLink.hidden = user.role !== 'admin';
  } catch {
    window.location.href = '/login';
  }
})();

document.addEventListener('DOMContentLoaded', () => {
  const logoutButton = document.querySelector('#logout-button');
  if (logoutButton) {
    logoutButton.addEventListener('click', async () => {
      await fetch('/api/auth/logout', { method: 'POST', cache: 'no-store' });
      window.location.replace('/');
    });
  }
});

// Minimal toast, used on pages that don't load fx.js (which replaces this with the animated version).
if (!window.toast) {
  let wrap;
  window.toast = (message, kind = 'info') => {
    wrap = wrap || Object.assign(document.createElement('div'), { className: 'toasts' });
    if (!wrap.isConnected) document.body.appendChild(wrap);
    const toast = document.createElement('div');
    toast.className = `toast ${kind}`;
    toast.textContent = message;
    wrap.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('in'));
    setTimeout(() => { toast.classList.remove('in'); setTimeout(() => toast.remove(), 300); }, 4200);
  };
}

// Lightweight, styled confirm dialog used in place of window.confirm() for
// destructive actions. Resolves true/false. The message is plain text (never HTML).
window.confirmAction = function confirmAction(message) {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    const box = document.createElement('div');
    box.className = 'confirm-box';
    const text = document.createElement('p');
    text.textContent = String(message);
    const actions = document.createElement('div');
    actions.className = 'confirm-actions';
    const cancel = document.createElement('button');
    cancel.className = 'button';
    cancel.dataset.choice = 'cancel';
    cancel.textContent = 'Cancel';
    const confirm = document.createElement('button');
    confirm.className = 'button button-danger';
    confirm.dataset.choice = 'confirm';
    confirm.textContent = 'Confirm';
    actions.append(cancel, confirm);
    box.append(text, actions);
    overlay.append(box);
    document.body.appendChild(overlay);
    overlay.addEventListener('click', event => {
      const choice = event.target?.dataset?.choice;
      if (choice) {
        overlay.remove();
        resolve(choice === 'confirm');
      } else if (event.target === overlay) {
        overlay.remove();
        resolve(false);
      }
    });
  });
};

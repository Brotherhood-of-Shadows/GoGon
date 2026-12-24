'use strict';
document.getElementById('loginForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.target.querySelector('button');
  const message = document.getElementById('loginError');
  button.disabled = true;
  message.textContent = '';
  try {
    const response = await fetch('api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: document.getElementById('username').value, password: document.getElementById('password').value }),
    });
    if (response.ok) return window.location.reload();
    message.textContent = (await response.json()).error;
  } catch {
    message.textContent = 'The arena site did not answer. Try again.';
  }
  button.disabled = false;
});

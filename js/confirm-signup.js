/** confirm.html: the button that confirms a next batch signup (#638). */

const BAD_LINK = 'This link didn’t work. Sign up again from the home page.';
const FAILED = 'Your address couldn’t be confirmed. Try again later.';

// Only the press confirms: mail scanners open links.
export function initConfirm(root, hash) {
  const button = root.querySelector('#confirm-button');
  const status = root.querySelector('#confirm-status');
  const token = hash.slice(1);
  if (!token) {
    button.hidden = true;
    status.textContent = BAD_LINK;
    return;
  }
  button.addEventListener('click', async () => {
    button.setAttribute('loading', '');
    status.textContent = '';
    try {
      const res = await fetch('/api/next-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      if (res.ok) {
        button.hidden = true;
        root.querySelector('#confirm-intro').hidden = true;
        status.textContent = 'Your address is confirmed. We’ll email you when there is news about the next batch.';
        status.focus();
        return;
      }
      status.textContent = (await res.json().catch(() => null))?.error || FAILED;
    } catch {
      status.textContent = FAILED;
    } finally {
      button.removeAttribute('loading');
    }
  });
}

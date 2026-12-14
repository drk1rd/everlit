// Copy buttons on the command lines.
for (const el of document.querySelectorAll('.cmd')) {
  const button = el.querySelector('button');
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(el.dataset.copy);
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Select and copy';
    }
    setTimeout(() => (button.textContent = 'Copy'), 1600);
  });
}

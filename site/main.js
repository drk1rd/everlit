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

// The recorded demo plays while it is on screen. For reduced motion it stays on its poster, with
// controls, so it only plays when asked to.
const demo = document.querySelector('video.demo');
if (demo) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    demo.controls = true;
  } else if ('IntersectionObserver' in window) {
    new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) void demo.play().catch(() => (demo.controls = true));
      else demo.pause();
    }).observe(demo);
  } else {
    demo.controls = true;
  }
}

// The replayed session in the hero: lines appear at the pace of a real session, then it starts
// over. It stays still for people who prefer reduced motion, and without JavaScript the whole
// transcript simply shows.
const replay = document.getElementById('replay');
const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
if (replay && !still && 'IntersectionObserver' in window) {
  const lines = [...replay.querySelectorAll('.ln')];
  // How long each kind of line holds before the next one appears, in milliseconds.
  const pause = {
    ps: 1100,
    meta: 700,
    dim: 700,
    agent: 500,
    you: 900,
    tool: 650,
    rule: 1600,
    ask: 1700,
    done: 5200,
  };
  let i = 0;
  let timer = 0;
  let visible = false;

  const step = () => {
    if (!visible || document.hidden) return;
    if (i === 0) for (const l of lines) l.classList.remove('shown', 'caret');
    const line = lines[i];
    lines[i - 1]?.classList.remove('caret');
    line.classList.add('shown', 'caret');
    const kind = [...line.classList].find((c) => c in pause) ?? 'tool';
    i = (i + 1) % lines.length;
    timer = setTimeout(step, pause[kind]);
  };
  const resume = () => {
    clearTimeout(timer);
    if (visible && !document.hidden) timer = setTimeout(step, 250);
  };

  replay.classList.add('playing');
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    resume();
  }).observe(replay);
  document.addEventListener('visibilitychange', resume);
}

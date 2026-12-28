// Clicks on links in the editor. Capture phase; a keyboard activation arrives as a click too.
export function onLinkClick(e, open) {
  // A diagram link is a real <a href>. Following it would reload the app, losing the newest
  // typing, or send a request for a page the host then blocks.
  if (e.target.closest?.('a')) e.preventDefault();
  const link = e.target.closest?.('[data-url]');
  if (link && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    e.stopPropagation();
    open(link.dataset.url);
  }
}

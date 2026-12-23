/** Full page reload after an update (own module so tests can replace it; jsdom cannot reload). */
export function reloadPage(): void {
  window.location.reload();
}

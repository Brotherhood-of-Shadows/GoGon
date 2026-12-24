// Runs before the first paint, so the page never flashes the other arena's options.
document.documentElement.dataset.arena = new URLSearchParams(location.search).get('arena') === 'moves' ? 'moves' : 'none';

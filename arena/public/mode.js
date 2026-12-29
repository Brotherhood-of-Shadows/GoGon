// Runs before the first paint, so the page never flashes another page's options.
document.documentElement.dataset.arena = ['moves', 'pvp'].find((page) => page === new URLSearchParams(location.search).get('arena')) ?? 'none';

// The npm package is a stub: Motion Studio now runs on a server. No dependency, so the two messages live here.
const messages = {
  it: 'Motion Studio ora funziona su un server: non si avvia più da qui. Chiedi l\'indirizzo a chi gestisce il server del tuo team, oppure installane uno: https://github.com/Aleloca/motion-studio#server', // i18n-ignore the CLI has no dependency: the stub's two messages live here
  en: 'Motion Studio now runs on a server: it no longer starts from here. Ask whoever runs your team\'s server for its address, or set one up: https://github.com/Aleloca/motion-studio#server',
};

const lang = (process.env['LC_ALL'] || process.env['LANG'] || '').toLowerCase();
console.error(lang.startsWith('it') ? messages.it : messages.en);
process.exit(1);

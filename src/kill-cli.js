// npm run kill: set the kill flag from another terminal. The running
// agent process sees the flag and stops cleanly.
const { triggerKill } = require('./kill');

triggerKill('manual: npm run kill');
console.log('Kill switch triggered. The agent will stop at the next safe point and leave the repository untouched.');
console.log('To restart, run: npm run reset-kill && npm start');
